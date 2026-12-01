import { createStore } from "zustand/vanilla";
import type { DesignCanvasFrameWire, Workspace } from "../../../platform/git";

interface VisibleDesignCanvas {
  workspace: Pick<Workspace, "id" | "path" | "placement" | "organizationId">;
  directoryId: string;
  pageId?: string;
  pageTitle?: string;
  frames: readonly Pick<DesignCanvasFrameWire, "file" | "frameId" | "sourceVersion" | "title">[];
}

/** Only the displayed canvas publishes here. Retained tabs keep their own selection. */
export const visibleDesignCanvas = createStore<{ canvas: VisibleDesignCanvas | null }>(() => ({ canvas: null }));

export function presentDesignCanvas(canvas: VisibleDesignCanvas): () => void {
  visibleDesignCanvas.setState({ canvas });
  return () => {
    if (visibleDesignCanvas.getState().canvas === canvas) visibleDesignCanvas.setState({ canvas: null });
  };
}
