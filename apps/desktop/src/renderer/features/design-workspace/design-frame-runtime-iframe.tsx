// ============================================
// COMPONENT: DesignFrameRuntimeIframe
// PURPOSE: Host one opaque HTML/CSS frame and connect its app-owned runtime
// USED IN: DesignCanvas
// ============================================

// --- IMPORTS ---

import { useDesignRevealPresented } from "./design-frame-retirement";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { DesignRuntimeSnapshot } from "@zeros/protocol/design-runtime";

import type { DesignCanvasFrameWire } from "../../platform/git";
import { useNativeRuntime } from "../../platform/runtime";
import { useDocumentAddress } from "../../platform/use-document-address";
import {
  connectDesignFrameRuntime,
  designFrameRuntime,
  type DesignFrameRuntimeConnection,
} from "../../platform/bridge/design-frame-runtime";
import { designProtocolFrameUrl } from "../../platform/bridge/design-protocol-url";
import { DesignFrameLoadError } from "./design-frame-load-error";
import {
  captureDesignRuntimeScreenshot,
  reconcileDesignRuntimeSnapshot,
  settleDesignSelectionDetails,
} from "./state/design-selection";
import { forgetDesignHeldStateRelease } from "./state/design-held-state";
import { restoreDesignLayerVisibility } from "./state/design-kept-visibility";
import {
  designFrameDocumentCache,
  designFrameDocumentKey,
  reconcileDesignWorkspaceRuntimeAudit,
  refreshDesignWorkspaceSnapshot,
} from "./state/design-workspace-cache";
import {
  useDesignAgentStylesheetPreviews,
  type DesignAgentStylesheetPreview,
} from "./state/design-agent-drafts";
import { useDesignFrameDocument } from "./state/use-design-frame-document";
import { useDesignSavedEditing } from "./design-saved-editing";
import { designWorkspaceView } from "./state/design-workspace-ui";
import { useDesignRuntimeStore } from "./state/design-runtime-store";
import { retainDesignResource } from "./state/design-resource-counters";
import type { DesignDocumentReplacement } from "./state/design-document-replacements";
import { useDesignDocumentReplacement } from "./state/use-design-document-replacement";

// --- TYPES ---

interface DesignFrameRuntimeIframeProps {
  /** Exact workspace owner for runtime requests and screenshot publication. */
  workspaceId: string;
  /** Per-launch authority for this exact workspace's custom-protocol route. */
  protocolCapability: string | null;
  /** Exact folder owner used by the composer selection lookup. */
  folder: string;
  /** Lightweight frame metadata plus its exact composed generation. */
  frame: DesignCanvasFrameWire;
  /** Hidden retained canvases must not capture or revalidate active readback. */
  active: boolean;
  playbackSessionId?: string | null;
  onPlaybackStopped?: (sessionId: string, error?: Error) => void;
  /** Selected frames receive priority screenshot refreshes. */
  selected: boolean;
  /** Semantic selection retained while a new document generation readies. */
  selectedNodeIds: readonly string[];
  /** A bounded first window receives speculative thumbnail captures. */
  autoCapture: boolean;
  /** Workspace-owned token mode applied inside the opaque frame runtime. */
  theme: string | null;
  /** The directory's default theme; values list theirs under its name. */
  baseTheme?: string | null;
  /** Last confirmed pixels cover unavoidable structural document navigation. */
  transitionCover: { sourceVersion: string; dataUrl: string } | null;
  /** A retained HTML document or decoded picture already supplies pixels. */
  underlayReady?: boolean;
  /** The frame is no longer live: this document stays mounted, undrawn and
   * inert, until the commit that replaced its pixels has been presented. */
  retiring?: boolean;
  /** The Design directory the canvas shows; an agent's in-flight edits of
   * its linked stylesheets apply to this frame live. */
  designDirectory?: string;
  /** The variant a main component frame shows: its document is that view of
   * the same generation. */
  variant?: string | null;
}

// --- WORKFLOWS ---

function scheduleIdle(work: () => void): () => void {
  const idleWindow = window as Window & {
    requestIdleCallback?: (
      callback: () => void,
      options?: { timeout: number },
    ) => number;
    cancelIdleCallback?: (handle: number) => void;
  };
  if (typeof idleWindow.requestIdleCallback === "function") {
    const handle = idleWindow.requestIdleCallback(work, { timeout: 1_000 });
    return () => idleWindow.cancelIdleCallback?.(handle);
  }
  const handle = window.setTimeout(work, 0);
  return () => window.clearTimeout(handle);
}

// --- RENDER ---

type DesignDocumentBuffer = "displayed" | "incoming";
const FRAME_HANDSHAKE_TIMEOUT_MS = 5_000;
/** A load that fails once is transient: the frame
 * reloads once, silently, and shows its error only if that fails too. */
const FRAME_LOAD_RETRY_DELAY_MS = 1_500;

/** One loaded document. The same generation can load again beside itself. */
function designFrameDocumentId(sourceVersion: string, attempt: number): string {
  return `${sourceVersion}:${attempt}`;
}

interface DesignFrameDocumentBufferProps {
  workspaceId: string;
  protocolCapability: string | null;
  folder: string;
  frame: DesignCanvasFrameWire;
  documentId: string;
  documentSourceVersion: string;
  variant: string | null;
  buffer: DesignDocumentBuffer;
  replacement: DesignDocumentReplacement | null;
  ready: boolean;
  retiring: boolean;
  runtimeActive: boolean;
  playbackSessionId: string | null;
  onPlaybackStopped?: (sessionId: string, error?: Error) => void;
  selected: boolean;
  selectedNodeIds: readonly string[];
  autoCapture: boolean;
  theme: string | null;
  /** The directory's default theme, sent with every theme applied. */
  baseTheme?: string | null;
  /** An agent's in-flight text per linked stylesheet of this directory. */
  stylesheetPreviews: ReadonlyMap<string, DesignAgentStylesheetPreview>;
  onSnapshot: (snapshot: DesignRuntimeSnapshot) => void;
  onConnection: (
    documentId: string,
    connection: DesignFrameRuntimeConnection | null,
  ) => void;
  onReady: (
    documentId: string,
    connection: DesignFrameRuntimeConnection,
  ) => void;
  onLoadFailure: (documentSourceVersion: string) => void;
}

/**
 * One immutable document generation. Structural updates mount a second buffer
 * beneath the currently painted iframe, so the browser can finish layout,
 * fonts, and raster work before one React commit swaps which buffer is shown.
 */
function DesignFrameDocumentBuffer({
  workspaceId,
  protocolCapability,
  folder,
  frame,
  documentId,
  documentSourceVersion,
  variant,
  buffer,
  replacement,
  ready,
  retiring,
  runtimeActive,
  playbackSessionId,
  onPlaybackStopped,
  selected,
  selectedNodeIds,
  autoCapture,
  theme,
  baseTheme,
  stylesheetPreviews,
  onSnapshot,
  onConnection,
  onReady,
  onLoadFailure,
}: DesignFrameDocumentBufferProps) {
  const nativeRuntime = useNativeRuntime();
  const { session: savedEditingSession, state: savedEditingState } = useDesignSavedEditing();
  const connectionRef = useRef<DesignFrameRuntimeConnection | null>(null);
  const [connectedRuntime, setConnectedRuntime] = useState<DesignFrameRuntimeConnection | null>(null);
  // Ready is layout, not composited pixels: a document revealed at ready can
  // show nothing for a frame. The pixels beneath it stop painting only once
  // this connection's document reports a produced frame.
  const [presentedRuntime, setPresentedRuntime] = useState<DesignFrameRuntimeConnection | null>(null);
  const revealed = useDesignRevealPresented(ready && buffer === "displayed" && !retiring);
  const [playingSessionId, setPlayingSessionId] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  useLayoutEffect(() => retainDesignResource("documentBuffers"), []);
  useLayoutEffect(() => buffer === "incoming" ? retainDesignResource("incomingDocumentBuffers") : undefined, [buffer]);
  useLayoutEffect(() => buffer === "incoming" ? replacement?.attach() : undefined, [buffer, replacement]);
  const loadedKeyRef = useRef<string | null>(null);
  const handshakeTimerRef = useRef<number | null>(null);
  const [failedProtocolSource, setFailedProtocolSource] = useState<
    string | null
  >(null);
  const latestRef = useRef({
    folder,
    frame,
    runtimeActive,
    playbackSessionId,
    onPlaybackStopped,
    selected,
    selectedNodeIds,
    autoCapture,
    theme,
    baseTheme,
    stylesheetPreviews,
    savedEditingSession,
  });
  latestRef.current = {
    folder,
    frame,
    runtimeActive,
    playbackSessionId,
    onPlaybackStopped,
    selected,
    selectedNodeIds,
    autoCapture,
    theme,
    baseTheme,
    stylesheetPreviews,
    savedEditingSession,
  };
  // Stylesheet previews this document shows, per connection: a new document
  // generation starts from its own saved text.
  const appliedSheetsRef = useRef<{
    connection: DesignFrameRuntimeConnection | null;
    sheets: Map<string, DesignAgentStylesheetPreview>;
  }>({ connection: null, sheets: new Map() });
  const sheetSyncRef = useRef<Promise<void> | null>(null);
  const sheetSyncAgainRef = useRef(false);
  const advisoryStylesSeenRef = useRef(false);
  const savedPreparationRef = useRef<{
    connection: DesignFrameRuntimeConnection;
    sourceVersion: string;
    theme: string | null;
    session: NonNullable<typeof savedEditingSession>;
    promise: Promise<void>;
  } | null>(null);
  /** The document the next sync serves: a reload mid-sync is served next. */
  const sheetSyncTargetRef = useRef<DesignFrameRuntimeConnection | null>(null);
  // A watcher may load this generation before an older tool's success event.
  // Such inherited previews are live only while that tool is still writing;
  // success must reveal this document's own authoritative stylesheet.
  const [inheritedSheetDrafts] = useState(
    () => new Set([...stylesheetPreviews.values()].map((preview) => preview.draftId)),
  );

  /** Bring the document's linked stylesheets in line with the agent's latest
   * drafts. A saved stylesheet stays only on a document that predates the draft;
   * a new generation starts from its own saved text. A discarded one restores the
   * document's own text. Serialized: the latest drafts and the newest
   * document always win, and a caller's promise settles after both. */
  const syncStylesheetPreviews = useCallback(
    (connection: DesignFrameRuntimeConnection): Promise<void> => {
      sheetSyncTargetRef.current = connection;
      if (sheetSyncRef.current) {
        sheetSyncAgainRef.current = true;
        return sheetSyncRef.current;
      }
      const run = (async () => {
        do {
          sheetSyncAgainRef.current = false;
          const target = sheetSyncTargetRef.current;
          if (!target || target !== connectionRef.current || !latestRef.current.runtimeActive ||
            target.isActive?.() === false || !target.supports("previewStylesheet")) continue;
          if (appliedSheetsRef.current.connection !== target)
            appliedSheetsRef.current = { connection: target, sheets: new Map() };
          const applied = appliedSheetsRef.current.sheets;
          const session = latestRef.current.savedEditingSession;
          if (session && !session.isCurrent()) continue;
          const saved = session?.editing === true;
          const previews = saved ? new Map<string, DesignAgentStylesheetPreview>() : latestRef.current.stylesheetPreviews;
          const current = () => target === connectionRef.current && target.isActive?.() !== false &&
            latestRef.current.runtimeActive && latestRef.current.savedEditingSession === session &&
            (!session || session.isCurrent()) && (session?.editing === true) === saved;
          try {
            for (const [file, preview] of previews) {
              if (!current()) { sheetSyncAgainRef.current = true; break; }
              // Saved drafts linger for the activity chip. Replaying one into
              // a new document can overwrite a later native save permanently.
              const previous = applied.get(file);
              if (
                preview.saved &&
                (previous?.draftId !== preview.draftId || inheritedSheetDrafts.has(preview.draftId))
              ) {
                if (previous?.draftId === preview.draftId) {
                  const result = await target.previewStylesheet(file, null);
                  applied.delete(file);
                  if (current()) onSnapshot(result.snapshot);
                }
                continue;
              }
              if (applied.get(file)?.css !== preview.css) {
                advisoryStylesSeenRef.current = true;
                session?.requireNativePixels();
                applied.set(file, preview);
                const result = await target.previewStylesheet(file, preview.css);
                if (current()) onSnapshot(result.snapshot);
              }
              applied.set(file, preview);
            }
            for (const [file, preview] of [...applied]) {
              if (!current()) { sheetSyncAgainRef.current = true; break; }
              if (previews.get(file)?.draftId === preview.draftId) continue;
              if (preview.saved && !saved) continue;
              const result = await target.previewStylesheet(file, null);
              applied.delete(file);
              if (current()) onSnapshot(result.snapshot);
            }
          } catch {
            // A preview is advisory and a replaced document rejects it; the
            // saved generation is authoritative. The next document still syncs.
          }
        } while (sheetSyncAgainRef.current);
      })().finally(() => {
        sheetSyncRef.current = null;
      });
      sheetSyncRef.current = run;
      return run;
    },
    [inheritedSheetDrafts, onSnapshot],
  );
  useLayoutEffect(() => {
    if (!runtimeActive || !savedEditingSession) return;
    if (advisoryStylesSeenRef.current) savedEditingSession.requireNativePixels();
    return savedEditingSession.registerPreparation(() => {
      const connection = connectionRef.current;
      if (!connection) return;
      const sourceVersion = connection.sourceVersion;
      const preparedTheme = latestRef.current.theme;
      const existing = savedPreparationRef.current;
      if (existing?.connection === connection && existing.sourceVersion === sourceVersion && existing.theme === preparedTheme && existing.session === savedEditingSession)
        return existing.promise;
      if (!advisoryStylesSeenRef.current) return;
      const assertCurrent = () => {
        if (!savedEditingSession.isCurrent() || !savedEditingSession.editing ||
          latestRef.current.savedEditingSession !== savedEditingSession ||
          !latestRef.current.runtimeActive || connectionRef.current !== connection ||
          latestRef.current.theme !== preparedTheme ||
          connection.isActive?.() === false || connection.sourceVersion !== sourceVersion ||
          latestRef.current.frame.sourceVersion !== sourceVersion)
          throw new Error("Saved-pixel preparation was superseded.");
      };
      const promise = (async () => {
        await syncStylesheetPreviews(connection);
        assertCurrent();
        if (appliedSheetsRef.current.sheets.size) throw new Error("The advisory stylesheet could not be restored.");
        const selectedIds = () => designWorkspaceView(workspaceId).selectedTargets
          .filter((target) => target.frame === frame.file && target.nodeId)
          .map((target) => target.nodeId!);
        // A late theme/stylesheet acknowledgement can advance the same
        // document while geometry is being read. Revalidate that generation
        // instead of permanently refusing editing; never publish mixed reads.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const snapshot = await connection.getSnapshot();
          assertCurrent();
          onSnapshot(snapshot);
          await settleDesignSelectionDetails(workspaceId, frame.file, sourceVersion);
          assertCurrent();
          const nodeIds = selectedIds();
          const details = await Promise.all(nodeIds.map((nodeId) => connection.getNodeDetails(nodeId)));
          const confirmed = await connection.getSnapshot();
          assertCurrent();
          if (confirmed.revision !== snapshot.revision || JSON.stringify(selectedIds()) !== JSON.stringify(nodeIds)) continue;
          for (const detail of details)
            useDesignRuntimeStore.getState().publishNodeDetails(workspaceId, latestRef.current.folder, frame.file, detail, sourceVersion);
          return;
        }
        throw new Error("The selected geometry changed while restoring saved pixels.");
      })();
      const preparation = { connection, sourceVersion, theme: preparedTheme, session: savedEditingSession, promise };
      savedPreparationRef.current = preparation;
      const clear = () => {
        if (savedPreparationRef.current === preparation) savedPreparationRef.current = null;
      };
      void promise.then(clear, clear);
      return promise;
    });
  }, [connectedRuntime, frame.file, frame.sourceVersion, onSnapshot, ready, runtimeActive, savedEditingSession, syncStylesheetPreviews, theme, workspaceId]);
  const protocolSource = nativeRuntime.ready
    ? designProtocolFrameUrl({
        workspaceId,
        capability: protocolCapability,
        frame: frame.file,
        sourceVersion: documentSourceVersion,
        variant,
      })
    : null;
  const useProtocol =
    protocolSource !== null && failedProtocolSource !== protocolSource;
  useLayoutEffect(() => useProtocol ? retainDesignResource("nativeDocumentBuffers") : undefined, [useProtocol]);
  const loadKey = `${workspaceId}\u0000${frame.file}\u0000${documentSourceVersion}\u0000${useProtocol ? protocolSource : "srcdoc"}`;
  const clearHandshakeTimer = useCallback(() => {
    if (handshakeTimerRef.current === null) return;
    window.clearTimeout(handshakeTimerRef.current);
    handshakeTimerRef.current = null;
  }, []);
  const failConnection = useCallback(
    (connection: DesignFrameRuntimeConnection) => {
      if (
        connectionRef.current !== connection ||
        !latestRef.current.runtimeActive
      )
        return;
      clearHandshakeTimer();
      connection.destroy();
      connectionRef.current = null;
      loadedKeyRef.current = null;
      onConnection(documentId, null);
      if (useProtocol) {
        // HTTP error pages fire load but cannot complete the private handshake.
        // Recover this one frame through the existing bounded, sanitized bridge
        // cache, and revalidate the workspace's per-launch capability/version.
        setFailedProtocolSource(protocolSource);
        void refreshDesignWorkspaceSnapshot(workspaceId).catch(() => {});
      } else {
        onLoadFailure(documentSourceVersion);
      }
    },
    [
      clearHandshakeTimer,
      documentId,
      documentSourceVersion,
      onConnection,
      onLoadFailure,
      protocolSource,
      useProtocol,
      workspaceId,
    ],
  );
  const watchHandshake = useCallback(
    (connection: DesignFrameRuntimeConnection) => {
      clearHandshakeTimer();
      if (
        !latestRef.current.runtimeActive ||
        connection.supports("getSnapshot")
      )
        return;
      handshakeTimerRef.current = window.setTimeout(
        () => failConnection(connection),
        FRAME_HANDSHAKE_TIMEOUT_MS,
      );
    },
    [clearHandshakeTimer, failConnection],
  );

  const setIframe = useCallback(
    (node: HTMLIFrameElement | null) => {
      if (node === iframeRef.current) return;
      clearHandshakeTimer();
      const priorNode = iframeRef.current;
      const priorConnection = connectionRef.current;
      priorConnection?.destroy();
      if (priorNode && priorConnection) queueMicrotask(() => {
        if (!priorNode.isConnected) priorConnection.destroy(true);
      });
      connectionRef.current = null;
      onConnection(documentId, null);
      iframeRef.current = node;
      if (!node) loadedKeyRef.current = null;
    },
    [clearHandshakeTimer, documentId, onConnection],
  );

  const connectCurrentIframe = useCallback(() => {
    const node = iframeRef.current;
    if (!node) return;
    connectionRef.current?.destroy();
    onConnection(documentId, null);
    const connection = connectDesignFrameRuntime(
      workspaceId,
      frame.file,
      documentSourceVersion,
      node,
      {
        isActive: () => latestRef.current.runtimeActive && !latestRef.current.playbackSessionId,
        onReady: (capabilities) => {
          clearHandshakeTimer();
          // An older runtime cannot report its first frame; ready is all it has.
          if (capabilities.painted !== true) setPresentedRuntime(connection);
        },
        onPainted: () => setPresentedRuntime(connection),
        onPlaybackStopped: ({ sessionId }) => latestRef.current.onPlaybackStopped?.(sessionId),
        onStateReleased: ({ holdId }) => forgetDesignHeldStateRelease(workspaceId, frame.file, holdId),
        onSnapshot: (snapshot, event) => {
          if (event !== "ready") {
            onSnapshot(snapshot);
            return;
          }
          const finishReady = () => {
            if (
              connectionRef.current === connection &&
              connection.sourceVersion === latestRef.current.frame.sourceVersion
            ) {
              onReady(documentId, connection);
            }
          };
          const hidden = restoreDesignLayerVisibility(workspaceId, frame.file, connection);
          if (!latestRef.current.runtimeActive) {
            onSnapshot(snapshot);
            finishReady();
            return;
          }
          void hidden
            .then(() => connection.setTheme(latestRef.current.theme, latestRef.current.baseTheme))
            .then(async (themedSnapshot) => {
              onSnapshot(themedSnapshot);
              // An agent's in-flight stylesheet shows before this generation
              // is revealed, so a reload never flashes the saved styles.
              await syncStylesheetPreviews(connection);
              if (!latestRef.current.playbackSessionId) {
                await settleDesignSelectionDetails(
                  workspaceId,
                  frame.file,
                  themedSnapshot.sourceVersion,
                );
              }
              finishReady();
            })
            .catch(() => {
              failConnection(connection);
            });
        },
      },
    );
    connectionRef.current = connection;
    setConnectedRuntime(connection);
    onConnection(documentId, connection);
    watchHandshake(connection);
  }, [
    clearHandshakeTimer,
    documentId,
    documentSourceVersion,
    failConnection,
    frame.file,
    onConnection,
    onReady,
    onSnapshot,
    syncStylesheetPreviews,
    workspaceId,
    watchHandshake,
  ]);

  // StrictMode can replay passive cleanup without replaying the DOM ref. The
  // second setup reconnects the already-loaded immutable buffer in that case.
  useEffect(() => {
    if (loadedKeyRef.current === loadKey && connectionRef.current === null) {
      connectCurrentIframe();
    }
    return () => {
      clearHandshakeTimer();
      connectionRef.current?.destroy();
      connectionRef.current = null;
      onConnection(documentId, null);
    };
  }, [
    clearHandshakeTimer,
    connectCurrentIframe,
    documentId,
    loadKey,
    onConnection,
  ]);

  useEffect(() => {
    const connection = connectionRef.current;
    if (runtimeActive && connection) watchHandshake(connection);
    return clearHandshakeTimer;
  }, [clearHandshakeTimer, runtimeActive, watchHandshake]);

  useEffect(() => {
    if (!runtimeActive || playbackSessionId || (!selected && !autoCapture)) return;
    const connection = connectionRef.current;
    if (!connection) return;
    void connection
      .getSnapshot()
      .then(onSnapshot)
      .catch(() => {
        // A replacement buffer publishes its own exact ready snapshot.
      });
  }, [autoCapture, onSnapshot, playbackSessionId, runtimeActive, selected]);

  // A frame's canvas size is its document's viewport, so a resize reflows the
  // document without a new source generation and the confirmed boxes must be
  // measured again. The document can report the old viewport for a frame or
  // more after the canvas draws the new size; such a read is retried.
  const viewportKey = `${frame.width}\u0000${frame.height}`;
  const viewportKeyRef = useRef(viewportKey);
  useEffect(() => {
    if (viewportKeyRef.current === viewportKey) return;
    viewportKeyRef.current = viewportKey;
    const connection = connectionRef.current;
    if (!ready || !runtimeActive || buffer !== "displayed" || playbackSessionId || !connection) return;
    const sourceVersion = connection.sourceVersion;
    const previous = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[frame.file]?.snapshot?.viewport;
    let cancelled = false;
    const current = () => !cancelled && connectionRef.current === connection &&
      connection.isActive?.() !== false && connection.sourceVersion === sourceVersion;
    void (async () => {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        if (!current() || !sourceVersion) return;
        const snapshot = await connection.getSnapshot().catch(() => null);
        if (!snapshot || !current()) return;
        if (previous && snapshot.viewport.width === previous.width && snapshot.viewport.height === previous.height)
          continue;
        const nodeIds = designWorkspaceView(workspaceId).selectedTargets
          .filter((target) => target.frame === frame.file && target.nodeId)
          .map((target) => target.nodeId!);
        const details = (await Promise.all(nodeIds.map((nodeId) => connection.getNodeDetails(nodeId).catch(() => null))))
          .filter((value): value is NonNullable<typeof value> => value !== null && value.sourceVersion === sourceVersion);
        if (!current()) return;
        // The snapshot's root details are just as fresh: the inspector edits a
        // selected frame through them.
        const refreshed = [snapshot.frame, ...details.filter((value) => value.oid !== snapshot.frame.oid)];
        useDesignRuntimeStore.getState().replaceFrameGeometry(workspaceId, frame.file, sourceVersion, snapshot, refreshed);
        return;
      }
    })();
    return () => { cancelled = true; };
  }, [buffer, frame.file, playbackSessionId, ready, runtimeActive, viewportKey, workspaceId]);

  useEffect(() => {
    if (!ready || !runtimeActive || buffer !== "displayed" || !playbackSessionId || !connectedRuntime) return;
    const controller = new AbortController();
    void connectedRuntime.setPlayback(playbackSessionId, true, controller.signal).then(() => {
      if (!controller.signal.aborted) setPlayingSessionId(playbackSessionId);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) latestRef.current.onPlaybackStopped?.(
        playbackSessionId, error instanceof Error ? error : new Error("Couldn’t play this frame."),
      );
    });
    return () => {
      controller.abort();
      if (connectedRuntime.supports("setPlayback")) {
        void connectedRuntime.setPlayback(playbackSessionId, false).catch(() => {});
      }
    };
  }, [buffer, connectedRuntime, playbackSessionId, ready, runtimeActive]);

  useEffect(() => {
    if (!runtimeActive) connectionRef.current?.cancelCaptures?.();
    if (!runtimeActive) return;
    const connection = connectionRef.current;
    if (!connection) return;
    void connection
      .setTheme(theme, baseTheme)
      .then(onSnapshot)
      .catch(() => {
        // A replacement buffer applies the latest theme before it is revealed.
      });
  }, [baseTheme, onSnapshot, runtimeActive, theme]);

  useEffect(() => {
    if (!runtimeActive) return;
    const connection = connectionRef.current;
    // Before its handshake a connection supports nothing; readiness syncs.
    if (connection) void syncStylesheetPreviews(connection);
  }, [runtimeActive, savedEditingState, stylesheetPreviews, syncStylesheetPreviews]);

  // A read error cached by an earlier attempt is not this buffer's: enabling
  // the read fetches again, and only that result decides.
  const [inheritedReadError] = useState(() =>
    designFrameDocumentCache.peekSnapshot(
      designFrameDocumentKey(workspaceId, frame.file, documentSourceVersion, variant),
    ).error,
  );
  const fallback = useDesignFrameDocument(
    workspaceId,
    frame.file,
    documentSourceVersion,
    runtimeActive && !useProtocol,
    variant,
  );
  useEffect(() => {
    if (runtimeActive && !useProtocol && fallback.error && fallback.error !== inheritedReadError && !fallback.data) {
      onLoadFailure(documentSourceVersion);
    }
  }, [
    documentSourceVersion,
    fallback.data,
    fallback.error,
    inheritedReadError,
    onLoadFailure,
    runtimeActive,
    useProtocol,
  ]);
  const document = useProtocol ? undefined : fallback.data?.srcDoc;
  const address = useDocumentAddress(document, "design");
  const source = useProtocol ? protocolSource : address;
  const fallbackSrcDoc =
    (address === null ? document : undefined) ??
    '<!doctype html><html><body style="margin:0"></body></html>';
  const interactive = ready && runtimeActive && buffer === "displayed" &&
    playbackSessionId !== null && playingSessionId === playbackSessionId;

  return (
    <iframe
      ref={setIframe}
      {...(source ? { src: source } : { srcDoc: fallbackSrcDoc })}
      sandbox="allow-scripts"
      data-design-document-source-version={documentSourceVersion}
      data-design-source-version={frame.sourceVersion}
      data-design-document-buffer={buffer}
      // A retiring document no longer counts as the frame's painted, editable
      // document: its passive pixels are showing.
      data-design-document-ready={ready && !retiring ? "" : undefined}
      data-design-document-presented={ready && !retiring && revealed && presentedRuntime !== null && presentedRuntime === connectedRuntime ? "" : undefined}
      data-design-frame-live={interactive ? "" : undefined}
      tabIndex={interactive ? 0 : -1}
      {...(!interactive ? { inert: "" } : {})}
      className={
        buffer === "displayed"
          ? interactive
            ? "zd-design-document pointer-events-auto relative z-[1] block border-0"
            : "zd-design-document pointer-events-none relative z-[1] block border-0"
          : "zd-design-document pointer-events-none absolute inset-0 z-0 block border-0"
      }
      style={{ visibility: buffer === "incoming" || !ready ? "hidden" : "inherit" }}
      aria-label={`${frame.title} design frame`}
      aria-hidden={buffer === "incoming" || !runtimeActive ? true : undefined}
      onLoad={() => {
        // The empty page of a frame that waits for its document.
        if (!source && !(address === null && document)) return;
        connectionRef.current?.destroy(true);
        connectionRef.current = null;
        loadedKeyRef.current = loadKey;
        connectCurrentIframe();
      }}
    />
  );
}

export function DesignFrameRuntimeIframe(props: DesignFrameRuntimeIframeProps) {
  // A new engine capability is a new document session even when the authored
  // generation is unchanged. An adopted live buffer may still have an older
  // immutable URL; reload the current generation and negotiate readiness anew.
  // A fresh document on each side of Play discards native form, details,
  // scroll and contenteditable state without ever writing authored source.
  // A changed workspace folder also retires pending saved-pixel preparation;
  // even identical frame bytes belong to a new document owner.
  return (
    <DesignFrameRuntimeSession
      // Showing another variant is another document of the same generation.
      key={`${props.workspaceId}\u0000${props.folder}\u0000${props.frame.file}\u0000${props.protocolCapability ?? "bridge"}\u0000${props.playbackSessionId ?? "editing"}\u0000${props.variant ?? ""}`}
      {...props}
      active={props.active && !props.retiring}
    />
  );
}

function DesignFrameRuntimeSession({
  workspaceId,
  protocolCapability,
  folder,
  frame,
  active,
  playbackSessionId = null,
  onPlaybackStopped,
  selected,
  selectedNodeIds,
  autoCapture,
  theme,
  baseTheme,
  transitionCover,
  underlayReady,
  retiring = false,
  designDirectory,
  variant = null,
}: DesignFrameRuntimeIframeProps) {
  const stylesheetPreviews = useDesignAgentStylesheetPreviews(
    workspaceId,
    designDirectory,
  );
  // A style-only generation advances the displayed connection in place. A
  // structural generation instead preloads an immutable incoming iframe while
  // the outgoing iframe continues to supply exact live text pixels.
  const [displayedSourceVersion, setDisplayedSourceVersion] = useState(
    frame.sourceVersion,
  );
  const [incomingSourceVersion, setIncomingSourceVersion] = useState<
    string | null
  >(null);
  const [replacementSourceVersion, setReplacementSourceVersion] = useState<string | null>(null);
  const [readyDocuments, setReadyDocuments] = useState<string[]>([]);
  const [failedSourceVersion, setFailedSourceVersion] = useState<string | null>(
    null,
  );
  // The attempt the displayed document came from, and the one the next loads in.
  const [displayedAttempt, setDisplayedAttempt] = useState(0);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const displayedDocument = designFrameDocumentId(displayedSourceVersion, displayedAttempt);
  const incomingDocument = incomingSourceVersion === null ? null : designFrameDocumentId(incomingSourceVersion, retryAttempt);
  const documentReady = readyDocuments.includes(displayedDocument);
  const reloadDocuments = useCallback(() => {
    const attempt = latestRef.current.retryAttempt + 1;
    setFailedSourceVersion(null);
    setRetryAttempt(attempt);
    // A document that is shown stays until its replacement can be.
    if (!latestRef.current.documentReady) {
      setDisplayedAttempt(attempt);
      setReplacementSourceVersion((current) => current === latestRef.current.displayedSourceVersion ? null : current);
    }
    void refreshDesignWorkspaceSnapshot(workspaceId).catch(() => {});
  }, [workspaceId]);
  // The generation that has had its silent reload; a manual Retry that fails
  // again shows the error at once, so failures never loop.
  const silentlyReloadedRef = useRef<string | null>(null);
  const silentReloadTimerRef = useRef<number | null>(null);
  const handleLoadFailure = useCallback((sourceVersion: string) => {
    if (!playbackSessionId && silentlyReloadedRef.current !== sourceVersion) {
      silentlyReloadedRef.current = sourceVersion;
      if (silentReloadTimerRef.current !== null) window.clearTimeout(silentReloadTimerRef.current);
      silentReloadTimerRef.current = window.setTimeout(() => {
        silentReloadTimerRef.current = null;
        // Recovery timers stop for inactive surfaces: an inactive frame keeps
        // its error for when it is shown again.
        if (latestRef.current.active) reloadDocuments();
        else setFailedSourceVersion(sourceVersion);
      }, FRAME_LOAD_RETRY_DELAY_MS);
      return;
    }
    setFailedSourceVersion(sourceVersion);
    if (playbackSessionId) onPlaybackStopped?.(playbackSessionId, new Error("Couldn’t load this frame for playback."));
  }, [onPlaybackStopped, playbackSessionId, reloadDocuments]);
  useEffect(() => () => {
    if (silentReloadTimerRef.current !== null) window.clearTimeout(silentReloadTimerRef.current);
  }, []);
  const connectionsByDocumentRef = useRef(
    new Map<string, DesignFrameRuntimeConnection>(),
  );
  const replacement = useDesignDocumentReplacement(
    active && replacementSourceVersion === frame.sourceVersion && failedSourceVersion !== frame.sourceVersion
      ? JSON.stringify([workspaceId, folder, designDirectory, frame.file, frame.sourceVersion, retryAttempt])
      : null,
    selected,
  );
  const captureKeyRef = useRef<string | null>(null);
  const cancelCaptureRef = useRef<(() => void) | null>(null);
  const swapFrameRef = useRef<number | null>(null);
  const latestRef = useRef({
    workspaceId,
    folder,
    frame,
    active,
    playbackSessionId,
    selected,
    selectedNodeIds,
    autoCapture,
    theme,
    displayedSourceVersion,
    documentReady,
    retryAttempt,
    incomingDocument,
  });
  latestRef.current = {
    workspaceId,
    folder,
    frame,
    active,
    playbackSessionId,
    selected,
    selectedNodeIds,
    autoCapture,
    theme,
    displayedSourceVersion,
    documentReady,
    retryAttempt,
    incomingDocument,
  };

  const cancelSwap = useCallback(() => {
    if (swapFrameRef.current === null) return;
    window.cancelAnimationFrame(swapFrameRef.current);
    swapFrameRef.current = null;
  }, []);

  /** Publish authoritative runtime state and schedule bounded real-pixel capture. */
  const handleSnapshot = useCallback((snapshot: DesignRuntimeSnapshot) => {
    const latest = latestRef.current;
    const {
      workspaceId: ownerId,
      folder: ownerFolder,
      frame: currentFrame,
    } = latest;
    if (!latest.active || latest.playbackSessionId) return;
    if (snapshot.sourceVersion !== currentFrame.sourceVersion) return;
    reconcileDesignRuntimeSnapshot({
      workspaceId: ownerId,
      folder: ownerFolder,
      frame: currentFrame,
      snapshot,
    });
    void reconcileDesignWorkspaceRuntimeAudit({
      workspaceId: ownerId,
      frame: currentFrame.file,
      sourceVersion: currentFrame.sourceVersion,
      warnings: snapshot.warnings,
    }).catch(() => {
      // The exact carried audit remains visible until a later ready/mutation
      // snapshot can complete the authoritative engine round trip.
    });
    if (!latest.selected && !latest.autoCapture) return;
    const captureKey = `${currentFrame.sourceVersion}:${snapshot.revision}`;
    if (captureKeyRef.current === captureKey) return;
    captureKeyRef.current = captureKey;
    cancelCaptureRef.current?.();
    cancelCaptureRef.current = scheduleIdle(() => {
      cancelCaptureRef.current = null;
      void captureDesignRuntimeScreenshot(
        ownerId,
        ownerFolder,
        currentFrame.file,
        currentFrame.sourceVersion,
        null,
        latest.selected ? 0.75 : 0.25,
      ).catch(() => {
        if (captureKeyRef.current === captureKey) {
          captureKeyRef.current = null;
        }
      });
    });
  }, []);

  const handleConnection = useCallback(
    (
      documentId: string,
      connection: DesignFrameRuntimeConnection | null,
    ) => {
      if (connection) {
        connectionsByDocumentRef.current.set(documentId, connection);
      } else {
        connectionsByDocumentRef.current.delete(documentId);
        setReadyDocuments((current) =>
          current.includes(documentId)
            ? current.filter((id) => id !== documentId)
            : current,
        );
      }
    },
    [],
  );

  const handleDocumentReady = useCallback(
    (documentId: string, connection: DesignFrameRuntimeConnection) => {
      if (connectionsByDocumentRef.current.get(documentId) !== connection) {
        return;
      }
      const [sourceVersion, attempt] = documentId.split(":") as [string, string];
      setReadyDocuments((current) =>
        current.includes(documentId)
          ? current
          : [...current, documentId].slice(-2),
      );
      setFailedSourceVersion((current) =>
        current === sourceVersion ? null : current,
      );
      if (silentlyReloadedRef.current === sourceVersion) silentlyReloadedRef.current = null;
      const latest = latestRef.current;
      if (
        latest.incomingDocument !== documentId ||
        latest.frame.sourceVersion !== sourceVersion
      ) {
        return;
      }
      cancelSwap();
      // Keep the outgoing document through the layout/readiness commit. Only
      // the promoted buffer paints: two translucent documents must not blend.
      swapFrameRef.current = window.requestAnimationFrame(() => {
        swapFrameRef.current = window.requestAnimationFrame(() => {
          swapFrameRef.current = null;
          const current = latestRef.current;
          if (
            current.incomingDocument !== documentId ||
            current.frame.sourceVersion !== sourceVersion ||
            connectionsByDocumentRef.current.get(documentId) !==
              connection ||
            designFrameRuntime(current.workspaceId, current.frame.file) !==
              connection
          ) {
            return;
          }
          setDisplayedSourceVersion(sourceVersion);
          setDisplayedAttempt(Number(attempt));
          setIncomingSourceVersion(null);
          setReplacementSourceVersion(null);
          setReadyDocuments([documentId]);
        });
      });
    },
    [cancelSwap],
  );

  useLayoutEffect(() => {
    // Decide on authoritative generation changes. History/style adoption can
    // advance the connection before publishing its snapshot; an unrelated
    // render during that gap must not reload the last saved generation and
    // discard the document's retained history.
    if (displayedSourceVersion === frame.sourceVersion) {
      setReplacementSourceVersion(null);
      return;
    }
    const displayedConnection = connectionsByDocumentRef.current.get(displayedDocument);
    if (
      displayedConnection &&
      designFrameRuntime(workspaceId, frame.file) === displayedConnection &&
      displayedConnection.sourceVersion === frame.sourceVersion
    ) {
      setReplacementSourceVersion(null);
      return;
    }
    setReplacementSourceVersion(frame.sourceVersion);
  }, [displayedDocument, displayedSourceVersion, frame.file, frame.sourceVersion, workspaceId]);

  useLayoutEffect(() => {
    if (!replacement || replacementSourceVersion !== frame.sourceVersion) {
      if (incomingSourceVersion !== null) {
        cancelSwap();
        setIncomingSourceVersion(null);
      }
      return;
    }
    if (incomingSourceVersion === frame.sourceVersion) return;
    cancelSwap();
    const next = designFrameDocumentId(frame.sourceVersion, retryAttempt);
    setReadyDocuments((current) => current.filter((id) => id !== next));
    setIncomingSourceVersion(frame.sourceVersion);
  }, [
    cancelSwap,
    frame.sourceVersion,
    incomingSourceVersion,
    replacement,
    replacementSourceVersion,
    retryAttempt,
  ]);

  // A replacement takes the frame's runtime as soon as it connects, before it
  // is swapped in. When the frame goes back to the generation still displayed
  // first (an undo straight after an edit), the replacement is abandoned and
  // the displayed document takes the frame back, so it is never left dead.
  const replacedDocumentRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const abandoned = incomingSourceVersion === null && replacedDocumentRef.current === displayedDocument;
    replacedDocumentRef.current = incomingSourceVersion === null ? null : displayedDocument;
    if (!active || incomingSourceVersion !== null) return;
    const displayed = connectionsByDocumentRef.current.get(displayedDocument);
    if (!displayed || displayedSourceVersion !== frame.sourceVersion && displayed.sourceVersion !== frame.sourceVersion) return;
    if (designFrameRuntime(workspaceId, frame.file) === displayed ? !abandoned
      : displayedSourceVersion !== frame.sourceVersion || !displayed.reinstate?.()) return;
    // The edit that asked for the replacement can still be painted here, and
    // undo passed this document by while the replacement was loading.
    const saved = displayed.supports("restoreGeneration") ? displayed.restoreGeneration(frame.sourceVersion, true) : null;
    void Promise.resolve(saved).then(() => displayed.getSnapshot()).then(handleSnapshot, () => {
      const latest = latestRef.current;
      if (designFrameRuntime(workspaceId, frame.file) !== displayed || latest.frame.sourceVersion !== frame.sourceVersion || latest.incomingDocument !== null) return;
      // It stays on the canvas while its generation loads beside it.
      if (displayedSourceVersion === frame.sourceVersion) setRetryAttempt((current) => current + 1);
      setReplacementSourceVersion(frame.sourceVersion);
    });
  }, [active, displayedDocument, displayedSourceVersion, frame.file, frame.sourceVersion, handleSnapshot, incomingSourceVersion, workspaceId]);

  useEffect(
    () => () => {
      cancelSwap();
      cancelCaptureRef.current?.();
      cancelCaptureRef.current = null;
    },
    [cancelSwap],
  );

  const transitionCoverUrl =
    transitionCover?.sourceVersion === displayedSourceVersion ||
    transitionCover?.sourceVersion === frame.sourceVersion
      ? transitionCover.dataUrl
      : null;
  const buffers: Array<{
    id: string;
    sourceVersion: string;
    buffer: DesignDocumentBuffer;
  }> = [
    { id: displayedDocument, sourceVersion: displayedSourceVersion, buffer: "displayed" },
    ...(active && replacement &&
    incomingSourceVersion &&
    incomingDocument &&
    incomingDocument !== displayedDocument
      ? ([
          { id: incomingDocument, sourceVersion: incomingSourceVersion, buffer: "incoming" },
        ] as const)
      : []),
  ];

  return (
    <div
      // A retiring document lies over the frame, out of the way of one that follows it.
      className={retiring ? "absolute inset-0 size-full overflow-hidden" : "relative size-full overflow-hidden"}
      data-design-frame-retiring-document={retiring ? "" : undefined}
      // Opacity, not visibility: Chromium frees a hidden frame's tiles while
      // the canvas frame that still draws them is on screen.
      style={retiring ? { opacity: 0 } : undefined}
    >
      {buffers.map((entry) => (
        <DesignFrameDocumentBuffer
          key={entry.id}
          workspaceId={workspaceId}
          protocolCapability={protocolCapability}
          folder={folder}
          frame={frame}
          documentId={entry.id}
          documentSourceVersion={entry.sourceVersion}
          variant={variant}
          buffer={entry.buffer}
          replacement={entry.buffer === "incoming" ? replacement : null}
          ready={readyDocuments.includes(entry.id)}
          retiring={retiring}
          runtimeActive={
            active &&
            (entry.buffer === "incoming" || incomingSourceVersion === null)
          }
          playbackSessionId={playbackSessionId}
          onPlaybackStopped={onPlaybackStopped}
          selected={selected}
          selectedNodeIds={selectedNodeIds}
          autoCapture={autoCapture}
          theme={theme}
          baseTheme={baseTheme}
          stylesheetPreviews={stylesheetPreviews}
          onSnapshot={handleSnapshot}
          onConnection={handleConnection}
          onReady={handleDocumentReady}
          onLoadFailure={handleLoadFailure}
        />
      ))}
      {!documentReady && !underlayReady ? (
        transitionCoverUrl ? (
          <img
            data-design-frame-transition-cover=""
            src={transitionCoverUrl}
            alt=""
            draggable={false}
            className="pointer-events-none absolute inset-0 z-[2] block size-full object-fill"
          />
        ) : (
          <div
            data-design-frame-transition-cover=""
            className="pointer-events-none absolute inset-0 z-[2]"
          />
        )
      ) : null}
      {active && failedSourceVersion === frame.sourceVersion ? (
        <DesignFrameLoadError onRetry={reloadDocuments} />
      ) : null}
    </div>
  );
}
