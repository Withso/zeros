import { createStore } from "zustand/vanilla";
import type { DesignCanvasFrameWire, DesignWorkspaceSnapshotWire, Workspace } from "../../../platform/git";
import { designFrameViews } from "./design-frame-view";

interface VisibleDesignCanvas {
  workspace: Pick<Workspace, "id" | "path" | "placement" | "organizationId">;
  directoryId: string;
  pageId?: string;
  pageTitle?: string;
  /** Every frame people can select, prepared or not. The engine resolves the
   * current source when it builds context, so an unprepared one has no version. */
  frames: readonly (Pick<DesignCanvasFrameWire, "file" | "frameId" | "title"> & { sourceVersion?: string })[];
}

/** Only the displayed canvas publishes here. Retained tabs keep their own selection. */
export const visibleDesignCanvas = createStore<{ canvas: VisibleDesignCanvas | null }>(() => ({ canvas: null }));

export function presentDesignCanvas(canvas: VisibleDesignCanvas): () => void {
  visibleDesignCanvas.setState({ canvas });
  return () => {
    if (visibleDesignCanvas.getState().canvas === canvas) visibleDesignCanvas.setState({ canvas: null });
  };
}

const published = new WeakMap<DesignWorkspaceSnapshotWire, VisibleDesignCanvas["frames"]>();
export function visibleCanvasFrames(snapshot: DesignWorkspaceSnapshotWire): VisibleDesignCanvas["frames"] {
  let frames = published.get(snapshot);
  if (!frames) {
    frames = designFrameViews(snapshot).map(({ file, frameId, title, sourceVersion }) => ({ file, frameId, title, sourceVersion }));
    published.set(snapshot, frames);
  }
  return frames;
}

interface CloudSelection {
  cwd: string;
  owner: string;
  repository: string;
  directory: string;
  revision: string;
  items: import("@zeros/protocol/agent-messages").MessageDesignFrame[];
}
export const visibleCloudSelection = createStore<{ selection: CloudSelection | null }>(() => ({ selection: null }));

export function presentCloudSelection(selection: CloudSelection) {
  visibleCloudSelection.setState({ selection });
  return () => {
    if (visibleCloudSelection.getState().selection === selection) visibleCloudSelection.setState({ selection: null });
  };
}
