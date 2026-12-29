import { useCallback, useSyncExternalStore } from "react";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

import { designFrameRuntime, waitForDesignFrameRuntime, type DesignFrameRuntimeConnection } from "../../../platform/bridge/design-frame-runtime";
import type { DesignCanvasFrameWire } from "../../../platform/git";
import { designFramePreparationProblem, designFrameViews, isPreparedDesignFrame } from "./design-frame-view";
import { designRuntimeFrameState, waitForDesignRuntimeFrame } from "./design-runtime-store";
import { designWorkspaceSnapshotCache, hasPendingDesignEdits } from "./design-workspace-cache";

/** Most frames have no running document. Few are opened at a time, so that
 * what is on screen keeps its own. */
const AT_ONCE = 4;
const OPEN_MS = 10_000;
/** A person waits for the menu, so the frame gets less time to open. */
const QUICK_MS = 1_500;
const LOOK_AGAIN_MS = 1_000;
const NONE: readonly string[] = Object.freeze([]);

const opening = new Map<string, readonly string[]>();
const listeners = new Set<() => void>();
const readOpening = (workspaceId: string) => opening.get(workspaceId) ?? NONE;

function open(workspaceId: string, file: string): () => void {
  const publish = (files: readonly string[]) => {
    if (files.length) opening.set(workspaceId, files);
    else opening.delete(workspaceId);
    for (const listener of listeners) listener();
  };
  publish([...readOpening(workspaceId), file]);
  return () => {
    // Another reader may still need the same frame.
    const files = [...readOpening(workspaceId)];
    files.splice(files.indexOf(file), 1);
    publish(files);
  };
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The frames the canvas runs for a moment only to read from them. */
export function useDesignFramesToRead(workspaceId: string | null): readonly string[] {
  const read = useCallback(() => workspaceId ? readOpening(workspaceId) : NONE, [workspaceId]);
  return useSyncExternalStore(subscribe, read, read);
}

const frameView = (workspaceId: string, file: string) => {
  const snapshot = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
  const frame = designFrameViews(snapshot).find((view) => view.file === file);
  return { frame: frame && isPreparedDesignFrame(frame) ? frame : null, gone: !frame || !!designFramePreparationProblem(snapshot, frame) };
};

/** A frame's root as last read, or null where that is no longer this source. */
export function knownDesignFrameRoot(workspaceId: string, file: string): DesignRuntimeNodeDetails | null {
  const { frame } = frameView(workspaceId, file), state = designRuntimeFrameState(workspaceId, file), root = state?.snapshot?.frame;
  if (!frame || !root || (state.sourceVersion !== frame.sourceVersion && !designFrameRuntime(workspaceId, file))) return null;
  return state.detailsByNode[root.oid] ?? root;
}

const changed = (workspaceId: string, signal: AbortSignal, ms: number) => new Promise<void>((resolve) => {
  const settle = () => {
    clearTimeout(timer);
    unsubscribe();
    signal.removeEventListener("abort", settle);
    resolve();
  };
  const timer = setTimeout(settle, ms), unsubscribe = designWorkspaceSnapshotCache.subscribe(workspaceId, settle);
  signal.addEventListener("abort", settle, { once: true });
});

/** Waits until an open frame runs its newest source. Null when it can't. */
async function running(workspaceId: string, file: string, isCurrent: () => boolean, signal: AbortSignal): Promise<{ frame: DesignCanvasFrameWire; runtime: DesignFrameRuntimeConnection } | null> {
  let until = performance.now() + OPEN_MS;
  while (!signal.aborted && isCurrent() && performance.now() < until) {
    // No frame gets ready while an edit is being saved.
    if (hasPendingDesignEdits(workspaceId)) until = performance.now() + OPEN_MS;
    const { frame, gone } = frameView(workspaceId, file);
    if (gone) return null;
    if (!frame) await changed(workspaceId, signal, LOOK_AGAIN_MS);
    else {
      // The source can change while it opens.
      const runtime = await waitForDesignFrameRuntime(workspaceId, file, LOOK_AGAIN_MS, { sourceVersion: frame.sourceVersion, signal });
      if (runtime) return { frame, runtime };
    }
  }
  throw new Error("The frames didn’t open in time.");
}

async function openRoot(workspaceId: string, file: string, isCurrent: () => boolean, signal: AbortSignal): Promise<DesignRuntimeNodeDetails | null> {
  const close = open(workspaceId, file);
  try {
    const opened = await running(workspaceId, file, isCurrent, signal);
    return opened && (await opened.runtime.getSnapshot(signal)).frame;
  } finally {
    close();
  }
}

/** Opens a frame that only shows its picture, for as long as `read` reads from
 * it. Null when the frame can't open or `isCurrent` ended meanwhile. */
export async function readOpenedDesignFrame<T>(workspaceId: string, file: string, isCurrent: () => boolean, read: (frame: DesignCanvasFrameWire) => Promise<T>): Promise<T | null> {
  const close = open(workspaceId, file);
  try {
    const opened = await running(workspaceId, file, isCurrent, new AbortController().signal).catch((error: unknown) => {
      if (isCurrent()) throw error;
      return null;
    });
    return opened && isCurrent() ? await read(opened.frame) : null;
  } finally {
    close();
  }
}

/** Reads the root of each of these frames, and opens the ones without a
 * running document for that. A frame that can't open has none. */
export async function readDesignFrameRoots(workspaceId: string, files: readonly string[], isCurrent: () => boolean): Promise<ReadonlyMap<string, DesignRuntimeNodeDetails | null>> {
  const roots = new Map<string, DesignRuntimeNodeDetails | null>(), left = [...files], stop = new AbortController();
  const next = async () => {
    for (let file = left.shift(); file !== undefined && !stop.signal.aborted; file = left.shift())
      roots.set(file, knownDesignFrameRoot(workspaceId, file) ?? await openRoot(workspaceId, file, isCurrent, stop.signal));
  };
  try {
    await Promise.all(Array.from({ length: AT_ONCE }, next));
    return roots;
  } finally {
    stop.abort();
  }
}

/** Runs `act` with its frame open: one that only shows its picture is opened
 * for it. Where that takes too long, `act` runs with the frame closed. */
export async function whileDesignFrameOpen(workspaceId: string, file: string, isCurrent: () => boolean, act: () => Promise<void>): Promise<void> {
  if (designFrameRuntime(workspaceId, file)) return act();
  const until = performance.now() + QUICK_MS;
  let ran = false;
  await readOpenedDesignFrame(workspaceId, file, () => isCurrent() && performance.now() < until, async ({ sourceVersion }) => {
    await waitForDesignRuntimeFrame(workspaceId, file, sourceVersion, until - performance.now());
    ran = true;
    await act();
  });
  if (!ran && isCurrent()) await act();
}
