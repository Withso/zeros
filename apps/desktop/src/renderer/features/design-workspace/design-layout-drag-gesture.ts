import type React from "react";
import { designIntrinsicPlacementStyles } from "@zeros/protocol/design-relocation";
import { designIntrinsicSizing } from "./design-layout-values";
import {
  DESIGN_RUNTIME_DOCUMENT_BODY_ID,
  type DesignRuntimeNodeDetails,
  type DesignRuntimeNodeGeometry,
} from "@zeros/protocol/design-runtime";
import type { DesignCanvasFrameWire } from "../../platform/git";
import { designFrameRuntime } from "../../platform/bridge/design-frame-runtime";
import {
  applyDesignEditCached,
  designWorkspaceSnapshotCache,
  designHistoryRunning,
  hasPendingDesignEdits,
  holdDesignHistory,
  prepareDesignMovementFrame,
  settledDesignRuntime,
  transferDesignNodeCached,
} from "./state/design-workspace-cache";
import { clearDesignNodeStylePreviewTransient } from "./state/design-selection";
import { publishDesignGestureLivePreview } from "./state/design-live-preview";
import {
  createDesignLayoutDropResolver,
  designLayoutDropSourceStyles,
  type DesignLayoutDrop,
} from "./design-layout-drag";
import { createDesignDragPresentation } from "./design-drag-presentation";
import { createDesignDragRoom, DESIGN_ROOM_MS, designMoveEase, designRoomCut, type DesignDragRoom } from "./design-drag-room";
import type { DesignOperation } from "@zeros/design-core";
import { designBackgroundWork } from "./state/design-background-work";
import { beginDesignPointerGesture } from "./design-pointer-gesture";
import { DESIGN_ARROW_CURSOR } from "./design-canvas-cursors";
import {
  DESIGN_MOVE_ACTIVATION_PIXELS,
  designSettledRelocation,
} from "./design-movement-geometry";
import { designTranslatedNodeGeometry } from "./design-canvas-math";
import {
  captureDesignPageOwner,
  designWorkspaceView,
  isCurrentDesignPageOwner,
} from "./state/design-workspace-ui";
import { useDesignRuntimeStore } from "./state/design-runtime-store";

const dragOwners = new WeakMap<object, object>();
const pendingSaves = new Map<string, Promise<void>>();

/** A window that isn't shown draws no frames, and a save must not wait for one. */
const nextFrame = () => new Promise<void>((resolve) => {
  requestAnimationFrame(() => resolve());
  setTimeout(resolve, 50);
});

/** A single-flight structural drag. Hit testing uses a frozen geometry set;
 * previews preserve DOM identity and the release is one undoable transaction. */
export function startDesignLayoutDrag(input: {
  event: React.PointerEvent<HTMLElement>;
  workspaceId: string;
  frame: DesignCanvasFrameWire;
  details: DesignRuntimeNodeDetails;
  zoom: () => number;
  point?: (pointer: { clientX: number; clientY: number }) => { x: number; y: number };
  /** Paint the selection where the layer is (a measurement) or where the
   * pointer puts it (its measured shape, moved). */
  paint: (
    details: DesignRuntimeNodeDetails | DesignRuntimeNodeGeometry,
    parent?: DesignRuntimeNodeDetails,
  ) => void;
  finished: () => void;
  clicked: () => void;
  failed: (error: unknown) => void;
  /** The layer shows a held state: measure nothing until the press becomes
   * a drag, since its held box is not where it rests. */
  held?: boolean;
  /** The press became a drag; called before the drag's first request. */
  activated?: () => void;
  /** A drag that was let go before this one and still waits for a save. */
  previous?: Promise<void> | null;
  /** `settled` never fails and ends when nothing of the drag is left. */
  saving?: (save: Promise<void>, settled: Promise<void>) => void;
  copied?: (frame: DesignCanvasFrameWire, nodeId: string) => void;
  /** Inside a row, a column or a grid the layer stays in the hand and the
   * others make room, instead of a line that shows where it goes. */
  makeRoom?: boolean;
  isCurrent?: () => boolean;
  detach?: (
    origin: { x: number; y: number },
    details: DesignRuntimeNodeDetails,
    presented: (frame: DesignCanvasFrameWire) => Promise<void>,
    canWrite: () => boolean,
    /** The pointer at release, in the source frame's coordinates. */
    pointer: { x: number; y: number },
    duplicateNodeId: string | undefined,
    frame: DesignCanvasFrameWire,
  ) => Promise<boolean>;
}): (() => void) | null {
  const { event, workspaceId } = input;
  let frame = input.frame;
  let details = input.details;
  const initialRuntime = designFrameRuntime(workspaceId, frame.file);
  if (
    !initialRuntime?.supports("previewLayout") ||
    !initialRuntime.supports("getLayoutTargets")
  )
    return null;
  let runtime = initialRuntime;
  /** What the press saw. After typing, the frame can be newer than its document. */
  const pressedVersion = initialRuntime.sourceVersion;
  // What was on its way at the press may still change what the frame shows.
  const undoing = designHistoryRunning(workspaceId);
  const unsettled = !!undoing || hasPendingDesignEdits(workspaceId);
  const duplicateNodeId = event.altKey ? `copy-${crypto.randomUUID()}` : undefined;
  const transactionId = `desktop:${crypto.randomUUID()}`;
  if (duplicateNodeId && (!runtime.previewStructure || !runtime.supports("previewStructure") || !runtime.supports("commitStructure"))) {
    input.failed(new Error("This document must finish updating before it can be copied."));
    event.preventDefault();
    event.stopPropagation();
    return () => {};
  }
  let originalDetails = details;
  let copyPreview: Promise<void> | null = null;
  const owner = event.currentTarget;
  const article = owner.closest<HTMLElement>("[data-design-frame]");
  if (!article) return null;
  const ownership = {};
  dragOwners.set(article, ownership);
  const pageOwner = captureDesignPageOwner(workspaceId);
  const saveKey = JSON.stringify([
    workspaceId,
    pageOwner.directoryId,
    pageOwner.pageId,
    pageOwner.revision,
    frame.file,
  ]);
  const previousSave = pendingSaves.get(saveKey);
  const selection = designWorkspaceView(workspaceId);
  let sourceVersion = runtime.sourceVersion;
  let geometry = {
    x: frame.x,
    y: frame.y,
    w: frame.width,
    h: frame.height,
    z: frame.z,
  };
  const currentFrame = () => designWorkspaceSnapshotCache
    .peekSnapshot(workspaceId)
    .data?.frames.find((item) => item.file === frame.file);
  const sameGeometry = (current: DesignCanvasFrameWire) =>
    current.x === frame.x &&
    current.y === frame.y &&
    current.width === frame.width &&
    current.height === frame.height &&
    current.z === frame.z;
  const frameIsCurrent = () => {
    const current = currentFrame();
    return !!current && current.sourceVersion === sourceVersion && sameGeometry(current);
  };
  let revision =
    useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[
      frame.file
    ]?.snapshot?.revision;
  let positioned = details.styles.position === "absolute";
  let freePosition =
    positioned && details.styles["--zeros-layout-origin-flow"] !== "1";
  let cancelled = false;
  let accepted = false;
  const ownsPointer = () =>
    dragOwners.get(article) === ownership &&
    input.isCurrent?.() !== false &&
    designWorkspaceView(workspaceId).selectionEvent ===
      selection.selectionEvent;
  const isCurrent = () =>
    (accepted || ownsPointer()) &&
    designFrameRuntime(workspaceId, frame.file) === runtime &&
    runtime.sourceVersion === sourceVersion &&
    runtime.isActive?.() !== false &&
    frameIsCurrent() &&
    isCurrentDesignPageOwner(pageOwner) &&
    designWorkspaceView(workspaceId).activeTheme === selection.activeTheme &&
    useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[
      frame.file
    ]?.snapshot?.revision === revision;
  const assertCurrent = () => {
    if (cancelled || !isCurrent())
      throw new Error(
        "The layer or its editing context changed during the move. Try the gesture again.",
      );
  };
  const bounds = article.getBoundingClientRect();
  const initialZoom = input.zoom();
  const grab = {
    x: (event.clientX - bounds.left) / initialZoom - details.rect.x,
    y: (event.clientY - bounds.top) / initialZoom - details.rect.y,
  };
  const start = { x: event.clientX, y: event.clientY };
  const resumeBackground = designBackgroundWork.pause();
  let point = { x: details.rect.x + grab.x, y: details.rect.y + grab.y };
  let targets: DesignRuntimeNodeDetails[] | null = null;
  let resolveDrop: ReturnType<typeof createDesignLayoutDropResolver> | null =
    null;
  let presentation: ReturnType<typeof createDesignDragPresentation> = null;
  let suppressed = false;
  let capturing = false;
  let preparationFailure: { error: unknown } | null = null;
  let latest: DesignLayoutDrop | null = null;
  let moved = false;
  let stopped = false;
  let released = false;
  let dirty = false;
  let sample = 0;
  let lastKey = "";
  /** Every style the drag has shown so far, by layer: a later sample leaves
   * out what an earlier one set, and passes by the parents it went over. */
  const previewed = new Map<string, Set<string>>();
  const remember = (updates: readonly { nodeId: string; styles: object }[]) => {
    for (const { nodeId, styles } of updates) {
      const shown = previewed.get(nodeId) ?? new Set<string>();
      for (const property of Object.keys(styles)) shown.add(property);
      previewed.set(nodeId, shown);
    }
  };
  let inFlight: Promise<void> | null = null;
  let animation: number | null = null;
  const line = document.createElement("div");
  line.dataset.designLayoutInsertion = "";
  line.className = "zd-design-layout-insertion";
  line.hidden = true;
  if (!input.makeRoom) article.appendChild(line);
  let room: DesignDragRoom | null = null;
  const roomFor = (drop: DesignLayoutDrop | null) => {
    if (!input.makeRoom || drop?.styles.position !== "relative") return null;
    return (room ??= createDesignDragRoom({ article,
      node: { ...input.details, ...details, styles: { ...input.details.styles, ...details.styles } } }));
  };
  /** The parents around `parentId` that cut it off, once they are known. */
  const cutting = new Map<string, readonly string[]>();
  let cutFor: string | null = null;
  const cutWith = (parentId: string) => {
    if (cutFor !== parentId) room?.cut([]);
    cutFor = parentId;
    let around = cutting.get(parentId);
    if (!around) {
      const ids: string[] = [];
      for (let id: string | null | undefined = parentId; id && id !== DESIGN_RUNTIME_DOCUMENT_BODY_ID && !ids.includes(id);
        id = targets?.find(({ oid }) => oid === id)?.layout?.parentId) ids.push(id);
      around = ids;
    }
    // Asked after the preview left, so they are measured with the layer in place.
    if (around.length) void Promise.all(around.map((id) => runtime.getNodeDetails(id).then(designRoomCut).catch(() => null))).then((found) => {
      const cuts = found.filter((cut) => cut !== null);
      cutting.set(parentId, cuts.map(({ id }) => id));
      if (cutFor === parentId) room?.cut(cuts);
    });
  };
  /** What gives the layers back to layout, for the next preview that leaves. */
  const givenBack: ReturnType<DesignDragRoom["rest"]>["others"] = [];
  const leaveRoom = () => {
    if (!room?.slot) return;
    const { own, others } = room.rest();
    givenBack.push(...others, { nodeId: details.oid, styles: own });
  };
  const origin = () => ({ x: point.x - grab.x, y: point.y - grab.y });
  const movedDetails = () => {
    const moved = origin();
    return room?.slot ? room.geometry(details, moved) : designTranslatedNodeGeometry(
      details,
      moved.x - details.rect.x,
      moved.y - details.rect.y,
    );
  };
  const paintLine = (drop: DesignLayoutDrop | null) => {
    const rect = drop?.indicator;
    line.hidden = !rect;
    if (rect)
      Object.assign(line.style, {
        left: `${rect.x}px`,
        top: `${rect.y}px`,
        width: `${Math.max(2 / input.zoom(), rect.width)}px`,
        height: `${Math.max(2 / input.zoom(), rect.height)}px`,
      });
  };
  const flush = async (): Promise<void> => {
    if (inFlight) return inFlight;
    if (refreshing) return refreshing;
    if (!dirty || !targets || stopped) return Promise.resolve();
    if (!isCurrent() || cancelled) {
      await refreshFrame();
      assertCurrent();
    }
    if (duplicateNodeId) {
      if (!copyPreview) inFlight = copyPreview = runtime.previewStructure!({ previewId: transactionId,
        operations: [{ type: "duplicate", nodeId: originalDetails.oid, duplicateNodeId }],
      }).then(() => {
        details = { ...originalDetails, oid: duplicateNodeId };
        resolveDrop = createDesignLayoutDropResolver(details, targets!, { zoom: input.zoom, preserveFreePosition: freePosition, copyOf: originalDetails.oid });
        if (stopped) void runtime.clearPreviewStructure?.(transactionId).catch(() => {});
      }).finally(() => { inFlight = null; });
      await copyPreview;
      if (stopped) return;
      assertCurrent();
    }
    dirty = false;
    latest = resolveDrop!(point, origin());
    paintLine(latest);
    if (!latest) {
      lastKey = "";
      leaveRoom();
      presentation ??= createDesignDragPresentation(
        workspaceId,
        { ...frame, sourceVersion: runtime.sourceVersion },
        details,
        article,
        { selection: true, zoom: input.zoom() },
      );
      presentation?.paint(origin());
      input.paint(movedDetails());
      // Outside its frame the layer can only be shown by its pixels. Capture
      // the layer alone, once and directly (background work is paused during
      // a gesture), at the resolution it is drawn: a cached crop carries the
      // frame behind it and was rendered for a smaller zoom.
      if (presentation && !presentation.isolated && !capturing) {
        capturing = true;
        void runtime
          .captureScreenshot(details.oid, presentation.wantedScale, undefined, "explicit", { isolate: true })
          .then((captured) => {
            if (stopped || !isCurrent()) return;
            presentation?.adopt(captured);
            schedule();
          })
          .catch(() => {});
      }
      if (!suppressed && presentation?.hasPixels) {
        suppressed = true;
        inFlight = runtime
          .previewLayout({
            updates: givenBack.splice(0),
            nodeIds: [],
            suppressNodeId: details.oid,
          })
          .then(() => {})
          .finally(() => {
            inFlight = null;
          });
        return inFlight;
      }
      return Promise.resolve();
    }
    const drop = latest;
    const paintedSample = sample;
    const key = JSON.stringify([drop.parentId, drop.beforeId, drop.styles]);
    const taken = roomFor(drop);
    if (!taken) leaveRoom();
    const hand = origin();
    const carried = taken?.carry(drop, hand, targets);
    if (carried) {
      remember([{ nodeId: details.oid, styles: carried.own }, ...carried.others]);
      taken!.paint(hand);
      if (key === lastKey) {
        inFlight = runtime
          .previewLayout({
            updates: [...givenBack.splice(0), { nodeId: details.oid, styles: carried.own }, ...carried.others],
            nodeIds: [],
            children: false,
          })
          .then(() => {})
          .finally(() => {
            inFlight = null;
          });
        return inFlight;
      }
    }
    if (key === lastKey) return Promise.resolve();
    lastKey = key;
    const parent = targets.find((candidate) => candidate.oid === drop.parentId);
    const updates = [
      ...givenBack.splice(0),
      { nodeId: details.oid, styles: { ...drop.styles, ...carried?.own } },
      ...(carried?.others ?? []),
    ];
    if (
      parent &&
      parent.oid !== details.layout?.parentId &&
      drop.styles.position === "absolute" &&
      parent.styles.position === "static"
    )
      updates.unshift({ nodeId: parent.oid, styles: { position: "relative" } });
    remember(updates);
    publishDesignGestureLivePreview(
      workspaceId,
      frame.file,
      details.oid,
      drop.styles,
    );
    const restorePaint = suppressed;
    suppressed = false;
    inFlight = runtime
      .previewLayout({
        updates,
        moves: [
          {
            nodeId: details.oid,
            parentId: drop.parentId,
            beforeId: drop.beforeId,
          },
        ],
        nodeIds: [details.oid],
        children: false,
        ...(restorePaint ? { suppressNodeId: null } : {}),
      })
      .then((geometries) => {
        const currentDrop =
          sample === paintedSample ? drop : resolveDrop?.(point, origin());
        const stillCurrent =
          currentDrop &&
          JSON.stringify([
            currentDrop.parentId,
            currentDrop.beforeId,
            currentDrop.styles,
          ]) === key;
        if (
          !stopped &&
          isCurrent() &&
          stillCurrent &&
          dragOwners.get(article) === ownership &&
          geometries[0]
        ) {
          presentation?.hide();
          input.paint(taken ? movedDetails() : geometries[0], parent);
        }
        // The hand may have moved on; layout's place holds for this order.
        if (!stopped && taken && geometries[0] && taken.settled(geometries[0], hand)) schedule(true);
      })
      .finally(() => {
        inFlight = null;
      });
    if (taken) cutWith(drop.parentId);
    return inFlight;
  };
  const schedule = (immediate = false) => {
    dirty = true;
    if (animation !== null || stopped) return;
    const update = () => {
      animation = null;
      void flush()
        .then(() => {
          // Once measured, the next preview leaves as soon as the runtime is
          // free: another frame's wait would add a frame of lag to the layer.
          // Until then a flush sends nothing, so it waits for a frame.
          if (dirty) schedule(targets !== null);
          else if (room?.moving) schedule();
        })
        .catch((error) => {
          if (!released && !stopped) {
            cancelPointerGesture();
            input.failed(error);
          }
        });
    };
    if (immediate) update();
    else animation = requestAnimationFrame(update);
  };
  let ready: Promise<void> | null = null;
  const prepare = (refresh = false) =>
    (ready ??= (async () => {
      await previousSave;
      await input.previous;
      const measure = async () => {
        frame = await prepareDesignMovementFrame(workspaceId, frame, undoing);
        const currentRuntime = unsettled || refresh ? await settledDesignRuntime(workspaceId, frame) : designFrameRuntime(workspaceId, frame.file);
        if (!currentRuntime || (!accepted && !ownsPointer()) || cancelled)
          throw new Error("The layer move no longer owns its editing context.");
        const currentRevision =
          useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[
            frame.file
          ]?.snapshot?.revision;
        if (
          !unsettled &&
          frame.sourceVersion === input.frame.sourceVersion &&
          frame.sourceVersion === pressedVersion &&
          (currentRuntime !== initialRuntime || currentRevision !== revision)
        )
          throw new Error(
            "The layer runtime changed before movement could be measured.",
          );
        runtime = currentRuntime;
        sourceVersion = frame.sourceVersion;
        geometry = {
          x: frame.x,
          y: frame.y,
          w: frame.width,
          h: frame.height,
          z: frame.z,
        };
        revision = currentRevision;
        assertCurrent();
        const read = await Promise.all([
          runtime.getLayoutTargets(undefined, details.oid),
          positioned
            ? runtime.getNodeDetails(details.oid, undefined, { relocation: true })
            // A flowing label reads its text sizing so a new parent keeps its
            // hug; it still moves as a flow layer, never as a relocation.
            : details.textEditable || details.textSizing
              ? runtime.getNodeDetails(details.oid)
              : Promise.resolve(null),
        ]);
        assertCurrent();
        return read;
      };
      const [result, measured] = await measure().catch((error: unknown) => {
        // The frame reads itself anew a moment after an undo or a save.
        if (!unsettled || cancelled || (!accepted && !ownsPointer())) throw error;
        return measure();
      });
      targets = result;
      // The last drag can already be visible while its inspector snapshot is
      // settling. Use the same current DOM snapshot for the moving node and its
      // destinations, including the cancellation baseline and pointer anchor.
      const current =
        measured ?? targets.find((target) => target.oid === details.oid);
      if (refresh && (!current || current.tag !== originalDetails.tag ||
        current.layout?.parentId !== originalDetails.layout?.parentId ||
        ["position", "left", "top", "order", "transform", "translate"].some(
          name => current.styles[name] !== originalDetails.styles[name],
        )))
        throw new Error("The layer changed during the move. Try the gesture again.");
      if (current && !stopped) details = current;
      if (current && !stopped && !refresh) {
        grab.x = (start.x - bounds.left) / initialZoom - current.rect.x;
        grab.y = (start.y - bounds.top) / initialZoom - current.rect.y;
      }
      positioned = details.styles.position === "absolute";
      freePosition =
        positioned && details.styles["--zeros-layout-origin-flow"] !== "1";
      if (positioned && !details.relocationContext) {
        details = await runtime.getNodeDetails(details.oid, undefined, {
          relocation: true,
        });
        assertCurrent();
      }
      if (positioned && !details.relocationContext)
        throw new Error(
          "This runtime cannot measure inherited appearance for safe layer movement.",
        );
      originalDetails = details;
      resolveDrop = createDesignLayoutDropResolver(details, targets, {
        zoom: input.zoom,
        preserveFreePosition: freePosition,
      });
      if (moved && !stopped && !refresh) schedule();
    })());
  // A source write can replace the document while the pointer is down.
  // Measure its own drop targets and keep the original grab point. The
  // eventual write still checks the exact version we measured.
  let refreshing: Promise<void> | null = null;
  const refreshFrame = async () => {
    if (refreshing) return refreshing;
    const next = currentFrame();
    if (!next || next.sourceVersion === sourceVersion || !sameGeometry(next) ||
      designWorkspaceView(workspaceId).activeTheme !== selection.activeTheme ||
      !isCurrentDesignPageOwner(pageOwner) || !ownsPointer() || cancelled) return;
    refreshing = (async () => {
      await restore();
      if (cancelled || stopped) return;
      room = null;
      presentation = null;
      capturing = suppressed = false;
      copyPreview = null;
      previewed.clear();
      cutting.clear();
      givenBack.length = 0;
      lastKey = "";
      latest = null;
      details = originalDetails;
      frame = next;
      ready = null;
      dirty = true;
      await prepare(true);
    })().finally(() => { refreshing = null; });
    return refreshing;
  };
  const move = (pointer: PointerEvent) => {
    if (pointer.pointerId !== event.pointerId || stopped) return;
    if (
      !moved &&
      Math.hypot(pointer.clientX - start.x, pointer.clientY - start.y) <
        DESIGN_MOVE_ACTIVATION_PIXELS
    )
      return;
    if (!moved) input.activated?.();
    moved = true;
    sample++;
    if (preparationFailure) {
      const { error } = preparationFailure;
      preparationFailure = null;
      if (!released && !stopped) {
        cancelPointerGesture();
        input.failed(error);
      }
      return;
    }
    if (!ready)
      void prepare().catch((error) => {
        if (!released && !stopped) {
          cancelPointerGesture();
          input.failed(error);
        }
      });
    point = input.point ? input.point(pointer) : {
      x: (pointer.clientX - bounds.left) / input.zoom(),
      y: (pointer.clientY - bounds.top) / input.zoom(),
    };
    // A free layer goes exactly where the pointer puts it, so its box is
    // painted there on every sample, as in a design tool. Waiting for the
    // runtime's measurement left it behind during continuous motion: each
    // reply describes a sample the pointer has already left. A flow slot is
    // only known once layout answers, so it keeps the measured paint.
    const predicted = resolveDrop?.(point, origin());
    if (!targets || predicted === null || predicted?.styles.position === "absolute" || input.makeRoom)
      input.paint(
        movedDetails(),
        predicted ? targets?.find((target) => target.oid === predicted.parentId) : undefined,
      );
    // The external visual follows every pointer, even while the source port
    // finishes its previous request. Late responses cannot move it backwards.
    if (suppressed) presentation?.paint(origin());
    // The shared pointer owner already sampled this move for the current paint.
    // Dispatch here rather than adding another frame before the live preview.
    schedule(true);
  };
  // The new document has no drag preview. Replay the last pointer sample
  // through the same placement checks even if the pointer hasn't moved.
  const stopFollowing = useDesignRuntimeStore.subscribe(({ byWorkspace }) => {
    if (!moved || stopped || refreshing || !ownsPointer()) return;
    const next = byWorkspace[workspaceId]?.frames[frame.file]?.snapshot;
    if (next && next.sourceVersion !== sourceVersion &&
      next.sourceVersion === designFrameRuntime(workspaceId, frame.file)?.sourceVersion) schedule();
  });
  const cleanup = () => {
    stopFollowing();
    if (animation !== null) cancelAnimationFrame(animation);
    animation = null;
    line.remove();
    input.finished();
  };
  /** Let go: the layer glides from the hand into its place, the last of the
   * others arrive, and layout has them all again before anything is saved. */
  const land = async (drop: DesignLayoutDrop) => {
    if (!room?.slot || !targets) return;
    const from = origin(), start = performance.now();
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (;;) {
      const now = performance.now();
      const share = still ? 0 : 1 - designMoveEase((now - start) / DESIGN_ROOM_MS);
      const { slot } = room;
      const hand = { x: slot.x + (from.x - slot.x) * share, y: slot.y + (from.y - slot.y) * share };
      const done = share === 0;
      const shown = room.geometry(details, hand);
      room.paint(hand, Math.min(share, 0.999));
      const { own, others } = done ? room.rest(drop.styles.translate) : room.carry(drop, hand, targets, now);
      remember([{ nodeId: details.oid, styles: own }, ...others]);
      await runtime.previewLayout({
        updates: [...givenBack.splice(0), { nodeId: details.oid, styles: own }, ...others],
        nodeIds: [],
        children: false,
      });
      assertCurrent();
      if (dragOwners.get(article) === ownership)
        input.paint(shown, targets.find((target) => target.oid === drop.parentId));
      if (done) break;
      await nextFrame();
    }
    await clearSlides();
  };
  /** The others keep nothing of the drag; the layer's own styles are the drop's. */
  const clearSlides = async () => {
    const ids = [...(room?.touched ?? [])];
    room?.touched.clear();
    await Promise.all(ids.map((nodeId) => {
      previewed.delete(nodeId);
      return clearDesignNodeStylePreviewTransient({ workspaceId, frame: frame.file, sourceVersion, nodeId }).catch(() => {});
    }));
  };
  const clearPreviewed = async (saved: readonly DesignOperation[] = []) => {
    const adopted = (nodeId: string, property: string) =>
      saved.some((operation) => operation.type === "node.set-styles" && operation.nodeId === nodeId && property in operation.styles);
    await Promise.all(
      [...previewed]
        .filter(([nodeId, properties]) => [...properties].some((property) => !adopted(nodeId, property)))
        .map(([nodeId]) =>
          clearDesignNodeStylePreviewTransient({
            workspaceId,
            frame: frame.file,
            sourceVersion,
            nodeId,
          }).catch(() => {}),
        ),
    );
  };
  /** A later drag of this frame previews only once this work is over, so what
   * is left of this one can always go, whatever has been pressed since. */
  const hold = (work: Promise<unknown>) => {
    const held: Promise<void> = work
      .then(() => {})
      .finally(() => {
        if (pendingSaves.get(saveKey) === held) pendingSaves.delete(saveKey);
      });
    pendingSaves.set(saveKey, held);
    return held;
  };
  const restore = async () => {
    room?.remove();
    await copyPreview?.catch(() => {});
    await inFlight?.catch(() => {});
    if (designFrameRuntime(workspaceId, frame.file) !== runtime) {
      presentation?.remove();
      return;
    }
    // The outline belongs to the newest press.
    const paints = () => dragOwners.get(article) === ownership;
    // Another edit was saved first. The document lives on with what the drag
    // painted, so all of it still goes and the outline follows the layer.
    const overtaken = runtime.sourceVersion !== sourceVersion && ownsPointer();
    if (previewed.size === 0 && !suppressed) {
      if (duplicateNodeId) await runtime.clearPreviewStructure?.(transactionId).catch(() => {});
      const restored = await runtime
        .getLayoutTargets(undefined, details.oid)
        .catch(() => []);
      const current = restored.find(
        (candidate) => candidate.oid === details.oid,
      );
      if (current && paints() && (overtaken || isCurrent()))
        input.paint(
          current,
          restored.find(
            (candidate) => candidate.oid === current.layout?.parentId,
          ),
        );
      presentation?.remove();
      return;
    }
    await runtime
      .previewLayout({
        updates: [],
        cancelMoves: true,
        nodeIds: [],
        suppressNodeId: null,
      })
      .catch(() => {});
    await clearPreviewed();
    if (duplicateNodeId) await runtime.clearPreviewStructure?.(transactionId).catch(() => {});
    if (overtaken) {
      const [left] = await runtime
        .previewLayout({ updates: [], nodeIds: [details.oid], children: false })
        .catch(() => []);
      if (left && ownsPointer()) input.paint(left);
    } else if (paints() && isCurrent())
      input.paint(
        originalDetails,
        targets?.find((target) => target.oid === details.layout?.parentId),
      );
    presentation?.remove();
  };
  const cancel = () => {
    if (released || stopped) return;
    cancelled = true;
    stopped = true;
    cleanup();
    void hold(Promise.all([previousSave, restore()])).finally(resumeBackground);
  };
  const finish = () => {
    if (released || stopped) return;
    if (!ownsPointer()) {
      cancel();
      return;
    }
    accepted = true;
    released = true;
    cleanup();
    if (!moved) {
      stopped = true;
      room?.remove();
      resumeBackground();
      input.clicked();
      return;
    }
    const save = (async () => {
      await prepare();
      if (refreshing || !frameIsCurrent()) {
        await inFlight;
        await refreshFrame();
        assertCurrent();
      }
      const settle = async () => {
        await inFlight;
        await flush();
        assertCurrent();
        stopped = true;
        return latest;
      };
      // Undo right after letting go waits in line behind this move, so a layer
      // in the hand takes its place in line before its last sample is drawn.
      const held = room?.slot ? resolveDrop!(point, origin()) : null;
      const inHand = held?.styles.position === "relative";
      const drop = inHand ? held : await settle();
      if (!room?.slot) {
        room?.remove();
        await clearSlides();
      }
      if (!drop) {
        const transferred = await input.detach?.(
          origin(),
          duplicateNodeId ? originalDetails : details,
          (target) => presentation?.handoff(target) ?? Promise.resolve(),
          isCurrent,
          { ...point },
          duplicateNodeId,
          frame,
        );
        if (duplicateNodeId) await runtime.clearPreviewStructure?.(transactionId).catch(() => {});
        if (!transferred) await restore();
        else presentation?.remove({ transferred: true });
        return;
      }
      if (
        freePosition &&
        drop.parentId === details.layout?.parentId &&
        origin().x === details.rect.x &&
        origin().y === details.rect.y
      ) {
        await restore();
        return;
      }
      if (drop.relocation && !duplicateNodeId) {
        // The preview carried every inherited value; the saved move keeps
        // only what the drop parent, measured now, would not give the layer.
        const parent = await runtime
          .getNodeDetails(drop.parentId, undefined, { relocation: true })
          .catch(() => null);
        assertCurrent();
        const relocation = designSettledRelocation(drop.relocation, details, parent);
        await transferDesignNodeCached(
          workspaceId,
          {
            frame: frame.file,
            pageId: pageOwner.pageId,
            sourceVersion,
            destinationFrame: frame.file,
            destinationSourceVersion: sourceVersion,
            nodeId: details.oid,
            parentId: drop.parentId,
            beforeId: drop.beforeId,
            relocation,
            styles: designIntrinsicPlacementStyles(designIntrinsicSizing(details)),
            movementGuard: { sourceVersion, geometry },
            x: frame.x,
            y: frame.y,
            w: frame.width,
            h: frame.height,
            z: frame.z,
          },
          isCurrent,
        );
        await clearPreviewed();
        presentation?.remove();
        return;
      }
      const publish = () => publishDesignGestureLivePreview(
        workspaceId,
        frame.file,
        details.oid,
        drop.styles,
        { settle: true },
      );
      if (!inHand) publish();
      const parent = targets?.find(
        (candidate) => candidate.oid === drop.parentId,
      );
      const operations: DesignOperation[] = [
        ...(duplicateNodeId ? [{ operationId: crypto.randomUUID(), type: "node.duplicate" as const, nodeId: originalDetails.oid, duplicateNodeId }] : []),
        {
          operationId: crypto.randomUUID(),
          type: "node.move",
          nodeId: drop.nodeId,
          parentId: drop.parentId,
          beforeId: drop.beforeId,
        },
      ];
      const sourceStyles = designLayoutDropSourceStyles(details, drop);
      if (Object.keys(sourceStyles).length)
        operations.push({
          operationId: crypto.randomUUID(),
          type: "node.set-styles",
          nodeId: details.oid,
          styles: sourceStyles,
          scope: "auto",
          responsiveContext: "base",
          stateContext: "default",
        });
      if (
        parent &&
        parent.oid !== details.layout?.parentId &&
        drop.styles.position === "absolute" &&
        parent.styles.position === "static"
      )
        operations.push({
          operationId: crypto.randomUUID(),
          type: "node.set-styles",
          nodeId: parent.oid,
          styles: { position: "relative" },
          scope: "auto",
          responsiveContext: "base",
          stateContext: "default",
        });
      const result = await applyDesignEditCached(
        workspaceId,
        { ...frame, sourceVersion },
        async () => {
          if (inHand) {
            await settle();
            publish();
            await land(drop);
            room?.remove();
          }
          return {
            schemaVersion: 1,
            transactionId,
            actor: { kind: "human", id: "desktop" },
            intent: duplicateNodeId ? "Copy and place layer" : "Move layer",
            createdAt: Date.now(),
            operations,
          };
        },
        { movementGuard: { sourceVersion, geometry }, isCurrent },
        duplicateNodeId ? { structurePreviewId: transactionId } : undefined,
      );
      if (duplicateNodeId) {
        await runtime.clearPreviewStructure?.(transactionId).catch(() => {});
        const confirmed = result.snapshot?.frames.find(candidate => candidate.file === frame.file);
        if (confirmed && ownsPointer() && isCurrentDesignPageOwner(pageOwner)) input.copied?.(confirmed, duplicateNodeId);
      }
      // The commit adopts only the styles it saved; the canvas still previews
      // the rest, which its layers compute without them. A press that came
      // since then leaves them to this: its drag previews after this save.
      await clearPreviewed(operations);
      presentation?.remove();
    })();
    const settled = hold(save.catch(async (error) => {
      stopped = true;
      await restore();
      input.failed(error);
    })).finally(resumeBackground);
    // The save may still wait for the one before it and measure: an undo
    // pressed meanwhile takes the move back, not the change before it.
    holdDesignHistory(workspaceId, settled);
    input.saving?.(save, settled);
  };
  event.preventDefault();
  event.stopPropagation();
  const cancelPointerGesture = beginDesignPointerGesture({
    target: owner,
    pointerId: event.pointerId,
    cursor: DESIGN_ARROW_CURSOR,
    onMove: move,
    onFinish: finish,
    onCancel: cancel,
  });
  // Pressing a layer is a drag's first signal. Measure its drop targets during
  // the activation travel, so the first move past it previews the layer at
  // once instead of waiting for that read. A click only discards the result;
  // a failure is reported by the first move, as it was when measured there.
  // A held layer is measured only once the drag has let go of its state.
  if (!input.held) {
    void prepare().catch((error: unknown) => {
      preparationFailure = { error };
    });
  }
  return cancelPointerGesture;
}
