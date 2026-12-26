// Canvas wiring for Design frame previews: the device-wide picture cache,
// the signed-in cloud account's scope, and the hooks the canvas and its frame
// surfaces read. Policy lives in design-frame-previews.ts.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { createIndexedDbDesignPreviewStore } from "../../../platform/design-preview-store";
import { designPreview } from "../../../platform/git";
import { getStoredAuthUser, onStoredIdentityChange, type AuthUser } from "../../auth/auth-store";
import {
  canBackgroundSyncCloudWorkspace,
  subscribeCloudWorkspaceRefresh,
} from "../../../state/cloud-workspace-catalog";
import { designBackgroundWork } from "./design-background-work";
import { designImageResidency } from "./design-image-residency";
import { DesignPreviewDecodes, type DesignDecodedPreviewLease } from "./design-preview-decodes";
import { useDesignImageState } from "./use-design-image-display";
import { designCaptureScheduler } from "../../../platform/bridge/design-capture-scheduler";
import { designSourceVectorCache, type DesignSourceVectorTarget } from "../design-source-vector";
import { forgetDesignGpuWorkspaces } from "../gpu/design-gpu-canvas";
import { loadDesignSurfaceVector, rasterizeDesignVector, renderDesignSourcePreview, type DesignSourcePreviewDeps } from "../design-source-preview";
import { designWorkspaceSnapshotCache } from "./design-workspace-cache";
import { DesignThumbnailBatches } from "./design-thumbnail-batches";
import { getActiveBridge } from "../../../platform/bridge/active-bridge";
import { subscribeCloudDesignEngine } from "../../../platform/bridge/direct-design-engine";
import { bridgeDesignThumbnailsRender } from "../../../platform/bridge/design-bridge";
import { DESIGN_THUMBNAILS_CAPABILITY } from "@zeros/protocol/design-capture";
import {
  DESIGN_PREVIEW_LEVELS,
  DesignFramePreviews,
  createDesignFramePicturedReader,
  designPreviewConnectionLost,
  designPreviewFrameKey,
  type DesignPreviewDemand,
  type DesignPreviewLevel,
  type DesignPreviewOwner,
  type DesignPreviewPicture,
  type DesignPreviewTarget,
} from "./design-frame-previews";
import { createDesignPreviewEncoder } from "./design-preview-encoding";

const previewEncoder = createDesignPreviewEncoder(typeof Worker === "undefined" ? null
  : () => new Worker(new URL("./design-preview-encode.worker.ts", import.meta.url), { type: "module" }),
// Opening a page encodes hundreds of pictures together; each queued encode
// holds its render slot, so a single worker starves the engine's batches.
Math.min(4, Math.max(1, Math.floor((globalThis.navigator?.hardwareConcurrency ?? 2) / 2))));

/** A cloud machine that draws no batches pictures one frame at a time on the
 * VM the agents run on, so its canvas renders only frames near the screen,
 * with a pause between pictures. */
const CLOUD_PREVIEW_RENDER_GAP_MS = 2_000;

let cloudScope: string | null = null;
let cloudAccount: string | null = null;
let accountGeneration = 0;
const scopeListeners = new Set<() => void>();

/** Pictures rendered from the frame's source vector at once. They share the
 * canvas's eight source load slots; native captures stay one at a time. */
const DESIGN_SOURCE_PREVIEW_CONCURRENCY = 4;

/** Counts for the explicit resources diagnostic; reasons carry no paths. */
const sourcePreviewUsage = { batched: 0, vector: 0, native: 0, fallbacks: 0, ineligible: {} as Record<string, number>, lastFallback: "",
  /** The first batch failure: later ones can follow from it. */
  firstBatchFailure: "",
  /** Summed milliseconds per vector stage, to locate a slow producer. */
  ms: { load: 0, raster: 0, encode: 0 } };
const recordStage = (stage: "load" | "raster" | "encode", ms: number) => { sourcePreviewUsage.ms[stage] += ms; };
const sourcePreviewDeps: DesignSourcePreviewDeps = {
  loadVector: loadDesignSurfaceVector,
  rasterize: rasterizeDesignVector,
  quiet: (signal) => designBackgroundWork.whenQuiet(signal),
};
export function designSourcePreviewUsage() {
  return { ...sourcePreviewUsage, ineligible: { ...sourcePreviewUsage.ineligible }, ms: { ...sourcePreviewUsage.ms } };
}
function ineligible(reason: string): null {
  sourcePreviewUsage.ineligible[reason] = (sourcePreviewUsage.ineligible[reason] ?? 0) + 1;
  return null;
}

/** A Local frame the vector path can picture. A frame with an admitted surface
 * cost also warms its vector for a later zoom-in. One without (its cost is
 * unknown, e.g. imported style sources) is pictured from its vector only at
 * the small overview levels; detail stays with the native capture host. */
/** One lookup per picture instead of a scan of a directory's frames. */
const frameIndexes = new WeakMap<readonly { file: string }[], Map<string, { file: string }>>();
function framesByFile<T extends { file: string }>(frames: readonly T[]): Map<string, T> {
  let index = frameIndexes.get(frames) as Map<string, T> | undefined;
  if (!index) frameIndexes.set(frames, index = new Map(frames.map((frame) => [frame.file, frame])));
  return index;
}

function designSourcePreviewTarget(owner: DesignPreviewOwner, input: { file: string; sourceVersion: string; theme: string | null; maxDimension: number }):
  { target: DesignSourceVectorTarget; cache: boolean } | null {
  if (isCloudWorkspace(owner.workspaceId)) return ineligible("cloud");
  const snapshot = designWorkspaceSnapshotCache.peekSnapshot(owner.workspaceId).data;
  if (!snapshot) return ineligible("snapshot");
  if (snapshot.directoryId !== owner.directoryId) return ineligible("directory");
  if (!snapshot.protocolCapability) return ineligible("capability");
  const frame = framesByFile(snapshot.frames).get(input.file);
  if (!frame || frame.sourceVersion !== input.sourceVersion) return ineligible("frame");
  const cost = frame.surfaceCost;
  const admitted = !!cost && cost.nodes > 0 && cost.sourceBytes > 0;
  if (!admitted && input.maxDimension > DESIGN_PREVIEW_LEVELS.overview) return ineligible("cost");
  return { cache: admitted, target: { workspaceId: owner.workspaceId, folder: snapshot.lint.workspacePath, directoryId: owner.directoryId,
    capability: snapshot.protocolCapability, file: input.file, sourceVersion: input.sourceVersion, theme: input.theme,
    width: frame.width, height: frame.height, imageBytes: admitted ? cost!.imageBytes : 0 } };
}

function nativeDesignPreview(owner: DesignPreviewOwner, input: { file: string; sourceVersion: string; theme: string | null;
  maxDimension: number; capture?: { key: string; priority: "visible" | "detail" | "nearby" } }, signal?: AbortSignal) {
  const render = () => designPreview(owner.workspaceId, {
    directoryId: owner.directoryId,
    frame: input.file,
    sourceVersion: input.sourceVersion,
    theme: input.theme,
    maxDimension: input.maxDimension,
  }, { signal, admitted: true });
  // The engine's capture host renders one picture at a time, shared with
  // in-frame captures; queue there rather than in the background lane.
  return input.capture ? designCaptureScheduler.schedule(input.capture.key, input.capture.priority, render, signal) : render();
}

/** Pictures in flight for an engine that batches them: enough to fill both
 * 64-frame batches it runs at once while the next fills. Larger levels stay
 * few: zooming in asks for many at once, and each is a large render, decode
 * and encode that would otherwise saturate the renderer mid-gesture. */
const DESIGN_THUMBNAIL_BATCH_CONCURRENCY = 192;
const DESIGN_LARGE_PICTURE_CONCURRENCY: Partial<Record<DesignPreviewLevel, number>> = { overview: 16, detail: DESIGN_SOURCE_PREVIEW_CONCURRENCY };

/** An engine with a capture host, on this device or on the cloud machine,
 * renders many frames per capture, out of the renderer process. */
function thumbnailsAvailable(owner: DesignPreviewOwner): boolean {
  return getActiveBridge()?.supportsEngineCapability?.(DESIGN_THUMBNAILS_CAPABILITY, owner.workspaceId) === true;
}

function cloudWithoutThumbnails(owner: DesignPreviewOwner): boolean {
  return isCloudWorkspace(owner.workspaceId) && !thumbnailsAvailable(owner);
}

/** The engine runs two thumbnail batches at once: one composes while the other captures. */
const designThumbnailBatches = new DesignThumbnailBatches((group, frames, signal) => {
  const bridge = getActiveBridge();
  if (!bridge) return Promise.reject(new Error("Design thumbnails need a connected engine."));
  return bridgeDesignThumbnailsRender(bridge, group.workspaceId, {
    directoryId: group.directoryId, theme: group.theme, colorScheme: group.colorScheme,
    maxDimension: group.maxDimension, frames,
  }, { signal });
}, { inFlight: 2 });

export const designFramePreviews = new DesignFramePreviews({
  displayBudget: designImageResidency,
  store: createIndexedDbDesignPreviewStore(),
  // Frames the source vector can represent are pictured from it in the
  // renderer: milliseconds each, several at once, the same pixels the canvas
  // tiles draw. Anything else (and any vector failure) keeps the native host.
  render: async (owner, input, signal, recall) => {
    if (thumbnailsAvailable(owner)) {
      try {
        // Today's previews render in the light scheme; batches keep the same pixels.
        const reply = await designThumbnailBatches.request({ workspaceId: owner.workspaceId, directoryId: owner.directoryId,
          theme: input.theme, colorScheme: "light", maxDimension: input.maxDimension },
        { file: input.file, sourceVersion: input.sourceVersion }, signal, recall);
        sourcePreviewUsage.batched++;
        return reply;
      } catch (error) {
        if (signal?.aborted || (recall?.signal.aborted && error === recall.signal.reason) || designPreviewConnectionLost(error)) throw error;
        sourcePreviewUsage.fallbacks++;
        sourcePreviewUsage.lastFallback = (error instanceof Error ? error.message : String(error)).slice(0, 120);
        if (!sourcePreviewUsage.firstBatchFailure) {
          const cause = error instanceof Error && error.cause instanceof Error ? ` (cause: ${error.cause.message})` : "";
          sourcePreviewUsage.firstBatchFailure = `${sourcePreviewUsage.lastFallback || "unknown"}${cause}`.slice(0, 400);
          console.warn(`[Zeros Design] thumbnail batch failed; using renderer pictures: ${sourcePreviewUsage.firstBatchFailure}`);
        }
      }
    }
    const source = designSourcePreviewTarget(owner, input);
    if (source) {
      try {
        const reply = await renderDesignSourcePreview(source.target, input.maxDimension, signal, sourcePreviewDeps,
          { cache: source.cache, timing: recordStage });
        sourcePreviewUsage.vector++;
        return reply;
      } catch (error) {
        if (signal?.aborted) throw error;
        sourcePreviewUsage.fallbacks++;
        sourcePreviewUsage.lastFallback = (error instanceof Error ? error.message : String(error)).slice(0, 120);
      }
    }
    sourcePreviewUsage.native++;
    return nativeDesignPreview(owner, input, signal);
  },
  concurrency: (owner, level) => (cloudWithoutThumbnails(owner) ? 1
    : !thumbnailsAvailable(owner) ? DESIGN_SOURCE_PREVIEW_CONCURRENCY
    : (level && DESIGN_LARGE_PICTURE_CONCURRENCY[level]) ?? DESIGN_THUMBNAIL_BATCH_CONCURRENCY),
  // One batch's small pictures arrive together. Were each to hold its slot
  // until it is encoded, the next batch would leave with the first few.
  freesOnArrival: (owner, level) => DESIGN_LARGE_PICTURE_CONCURRENCY[level] === undefined && thumbnailsAvailable(owner),
  quietMs: () => designBackgroundWork.quietRemainingMs(),
  // A render waits for a quiet slot in the canvas's background lane and then
  // leaves it, so tiles and audits never queue behind its round trip. Each
  // parallel render waits under its own key. A batching engine renders out of
  // this process: its requests only wait for input to rest, together, so a
  // batch can fill instead of leaving the lane one idle callback at a time.
  schedule: async (work, capture) => {
    if (capture?.owner && thumbnailsAvailable(capture.owner)) {
      await designBackgroundWork.whenQuiet(capture.signal);
      return work();
    }
    return (await designBackgroundWork.schedule(`design-preview:${capture?.key ?? ""}`, async () => true)) ? work() : null;
  },
  encode: previewEncoder.encode,
  downscale: previewEncoder.downscale,
  canProduce: (owner) => {
    if (!isCloudWorkspace(owner.workspaceId)) return true;
    const target = parseCloudWorkspaceKey(owner.workspaceId);
    return !!target && owner.scope === cloudScope && canBackgroundSyncCloudWorkspace(target);
  },
  rendersFar: (owner) => !cloudWithoutThumbnails(owner),
  renderGapMs: (owner) => (cloudWithoutThumbnails(owner) ? CLOUD_PREVIEW_RENDER_GAP_MS : 0),
  createUrl: (blob) => URL.createObjectURL(blob),
  revokeUrl: (url) => URL.revokeObjectURL(url),
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  visible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
});

export const designPreviewDecodes = new DesignPreviewDecodes({
  acquire: (target, accept) => designFramePreviews.acquire(target, accept),
  hasPicture: (target) => !!designFramePreviews.picture(target),
  retain: (key) => designFramePreviews.pin(key),
  decode: decodeDesignPreviewPicture,
});
designImageResidency.subscribePressure(fits => {
  designPreviewDecodes.reclaimWarmUntil(fits);
  if (!fits()) designSourceVectorCache.clearWarmImages(fits);
});

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    designFramePreviews.resume();
  });
}
// A VM that starts running lets its canvas render the pictures it is missing.
subscribeCloudWorkspaceRefresh(() => designFramePreviews.resume());
// Far frames wait until the VM has said that it draws batches.
subscribeCloudDesignEngine(() => designFramePreviews.resume());

async function accountDigest(account: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(account)));
  return Array.from(bytes.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The signed-in cloud account, or null when signed out. Cloud pictures are
 * stored under a digest of it and shown only to it. */
function followAccount(user: AuthUser | null | undefined): void {
  const account = user?.accountId ?? user?.sub ?? null;
  if (account === cloudAccount) return;
  cloudAccount = account;
  const generation = ++accountGeneration;
  const install = (scope: string | null) => {
    if (generation !== accountGeneration) return;
    cloudScope = scope;
    designPreviewDecodes.clearWarm();
    designFramePreviews.retainCloudScope(scope);
    for (const listener of [...scopeListeners]) listener();
  };
  if (!account) {
    install(null);
    return;
  }
  install(null);
  void accountDigest(account).then((digest) => install(`cloud:${digest}`), () => install(null));
}
// Followed here, beside its only reader: while nobody says who is signed in, a cloud canvas has no pictures.
followAccount(getStoredAuthUser());
onStoredIdentityChange(followAccount);

/** A workspace was removed; its pictures go from memory and disk. */
export function forgetDesignFramePreviews(workspaceIds: readonly string[]): void {
  forgetDesignGpuWorkspaces(workspaceIds);
  designSourceVectorCache.forgetWorkspaces(workspaceIds);
  designPreviewDecodes.forgetWorkspaces(workspaceIds);
  designFramePreviews.forgetWorkspaces(workspaceIds);
}

function subscribeScope(listener: () => void) {
  scopeListeners.add(listener);
  return () => { scopeListeners.delete(listener); };
}

/** The picture owner for a canvas: Local workspaces always, cloud ones only
 * for a signed-in account. */
export function useDesignPreviewOwner(
  workspaceId: string | null | undefined,
  directoryId: string | null | undefined,
): DesignPreviewOwner | null {
  const scope = useSyncExternalStore(subscribeScope, () => cloudScope, () => cloudScope);
  return useMemo(() => {
    if (!workspaceId || !directoryId) return null;
    if (!isCloudWorkspace(workspaceId)) return { scope: "local", workspaceId, directoryId };
    return scope ? { scope, workspaceId, directoryId } : null;
  }, [directoryId, scope, workspaceId]);
}

/** The canvas states what it shows while it is the active surface. */
export function useDesignFramePreviewDemand(demand: DesignPreviewDemand | null): void {
  const token = useRef({}).current;
  useEffect(() => {
    designPreviewDecodes.setOwner(token, demand);
    designFramePreviews.setDemand(token, demand);
  }, [demand, token]);
  useEffect(() => () => {
    designPreviewDecodes.setOwner(token, null);
    designFramePreviews.setDemand(token, null);
  }, [token]);
}

/** Decode only after reserving its pixels, and release the decoder itself on
 * cancellation or eviction. A warm cache retains the actual decoded image. */
export async function decodeDesignPreviewPicture(picture: DesignPreviewPicture, signal: AbortSignal): Promise<{ element: HTMLImageElement; dispose(): void }> {
  const image = new Image();
  const cancel = () => { image.src = ""; };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) throw new Error("Preview display was superseded.");
    image.src = picture.url;
    await image.decode();
    if (signal.aborted || image.naturalWidth !== picture.width || image.naturalHeight !== picture.height)
      throw new Error("Preview display dimensions or owner changed.");
    return { element: image, dispose: cancel };
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** The picture a visible/admitted surface paints. Both old and incoming pixels
 * own leases through decode; the old lease ends after React replaces its DOM. */
export function useDesignFramePreview(target: DesignPreviewTarget | null): (DesignPreviewPicture & { image: HTMLImageElement | null }) | null {
  const owner = target?.owner;
  const frameKey = owner && target ? designPreviewFrameKey(owner, target.file, target.theme) : null;
  const subscribe = useMemo(
    () => (listener: () => void) => frameKey ? designFramePreviews.subscribe(frameKey, listener) : () => {},
    [frameKey],
  );
  const version = useSyncExternalStore(
    subscribe,
    () => (frameKey ? designFramePreviews.version(frameKey) : 0),
    () => 0,
  );
  const sourceVersion = target?.sourceVersion;
  const level = target?.level;
  const stableTarget = useMemo(
    () => target,
    // The target's identity is these fields, not its per-render wrapper.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [frameKey, level, sourceVersion],
  );
  const [shown, setShown] = useDesignImageState<{ frameKey: string; lease: DesignDecodedPreviewLease }>();
  const shownRef = useRef(shown);
  shownRef.current = shown;
  // Publish cover readiness only after this decoded lease is committed. An
  // encoded cache hit alone cannot authorize retiring the live document.
  useLayoutEffect(() => { shown?.lease.confirmDecoded(); }, [shown]);
  useLayoutEffect(() => {
    if (!stableTarget || !frameKey) {
      setShown(null);
      return;
    }
    let shownKey = shownRef.current?.frameKey === frameKey ? shownRef.current.lease.picture.key : null;
    if (!shownKey) {
      // The preferred encoded level may have arrived while this frame was
      // culled. Paint its already-decoded cover before starting that upgrade.
      const cover = designPreviewDecodes.acquireReady(stableTarget);
      shownKey = cover?.picture.key ?? null;
      setShown(cover ? { frameKey, lease: cover } : null);
    }
    let cancelled = false;
    let decoding = false;
    let stopWaiting: (() => void) | undefined;
    let releasePending: (() => void) | undefined;
    const attempt = () => {
      if (cancelled || decoding) return;
      const lease = designPreviewDecodes.acquire(stableTarget);
      if (!lease) {
        stopWaiting ??= designFramePreviews.subscribeAvailable(attempt);
        return;
      }
      if (lease.picture.key !== designFramePreviews.picture(stableTarget)?.key)
        stopWaiting ??= designFramePreviews.subscribeAvailable(attempt);
      if (lease.picture.key === shownKey) {
        lease.release();
        return;
      }
      decoding = true;
      let transferred = false;
      releasePending = () => { if (!transferred) lease.release(); };
      const publish = () => {
        if (cancelled) return;
        transferred = true;
        shownKey = lease.picture.key;
        setShown({ frameKey, lease });
      };
      // A culled frame's owned decoder is ready synchronously. A layout
      // publication lets React install those pixels before the camera paints.
      if (lease.ready) { publish(); decoding = false; return; }
      void lease.whenReady.then(publish).catch(() => {
        // Keep the last confirmed same-frame pixels or its live document.
      }).finally(() => {
        decoding = false;
        if (!transferred) lease.release();
      });
    };
    attempt();
    return () => {
      cancelled = true;
      stopWaiting?.();
      releasePending?.();
    };
  }, [frameKey, stableTarget, version, setShown]);
  return useMemo(() => shown && shown.frameKey === frameKey ? {
    ...shown.lease.picture, current: shown.lease.picture.sourceVersion === sourceVersion, image: shown.lease.image,
  } : null, [frameKey, shown, sourceVersion]);
}

/** Frames with a picture of their current generation. Pictures arrive in
 * batches at most every 100ms; the canvas re-renders only when the set's
 * members change, and never while it is inactive (a retained hidden canvas
 * stays inert and reads the set again when it returns). */
export function useDesignFramePictured(
  owner: DesignPreviewOwner | null,
  theme: string | null,
  frames: readonly { file: string; sourceVersion: string }[],
  active: boolean,
  renderScale = 0,
): ReadonlySet<string> {
  const reader = useRef<ReturnType<typeof createDesignFramePicturedReader> | null>(null);
  reader.current ??= createDesignFramePicturedReader({
    changes: () => designFramePreviews.changes(),
    pictured: (owner, theme, frames, scale) => designFramePreviews.pictured(owner, theme, frames, scale, true),
  });
  const subscribe = useCallback(
    (listener: () => void) => (active ? designFramePreviews.subscribeChanges(listener) : () => {}),
    [active],
  );
  const read = () => reader.current!(owner, theme, frames, renderScale);
  return useSyncExternalStore(subscribe, read, read);
}
