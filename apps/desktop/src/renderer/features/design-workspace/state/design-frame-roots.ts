import { useCallback, useSyncExternalStore } from "react";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

import { designFrameRuntime, waitForDesignFrameRuntime } from "../../../platform/bridge/design-frame-runtime";
import { designFramePreparationProblem, designFrameViews, isPreparedDesignFrame } from "./design-frame-view";
import { designRuntimeFrameState } from "./design-runtime-store";
import { designWorkspaceSnapshotCache, hasPendingDesignEdits } from "./design-workspace-cache";

/** Most frames have no running document. Few are opened at a time, so that
 * what is on screen keeps its own. */
const AT_ONCE = 4;
const OPEN_MS = 10_000;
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
  return () => publish(readOpening(workspaceId).filter((other) => other !== file));
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The frames the canvas runs for a moment only to read their root. */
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

async function openRoot(workspaceId: string, file: string, isCurrent: () => boolean, signal: AbortSignal): Promise<DesignRuntimeNodeDetails | null> {
  const close = open(workspaceId, file);
  let until = performance.now() + OPEN_MS;
  try {
    while (!signal.aborted && isCurrent() && performance.now() < until) {
      // No frame gets ready while an edit is being saved.
      if (hasPendingDesignEdits(workspaceId)) until = performance.now() + OPEN_MS;
      const { frame, gone } = frameView(workspaceId, file);
      if (gone) return null;
      if (!frame) await changed(workspaceId, signal, LOOK_AGAIN_MS);
      else {
        // The source can change while it opens.
        const runtime = await waitForDesignFrameRuntime(workspaceId, file, LOOK_AGAIN_MS, { sourceVersion: frame.sourceVersion, signal });
        if (runtime) return (await runtime.getSnapshot(signal)).frame;
      }
    }
    throw new Error("The frames didn’t open in time.");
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
