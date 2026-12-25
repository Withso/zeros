// PURPOSE: Hide and Show for what is selected: the same as the eye of its rows
// in Layers. It changes only what the canvas shows, never the file.

import { toast } from "../../../shared/ui/primitives";
import { errorMessage } from "../design-workspace-error";
import { useDesignRuntimeStore } from "./design-runtime-store";
import { setDesignNodeVisibility } from "./design-selection";
import { designWorkspaceView } from "./design-workspace-ui";

export interface DesignSelectionHiding {
  /** Every selected layer is hidden, so the way out is Show. */
  readonly hidden: boolean;
  toggle(): Promise<void>;
}

/** Null without a layer that can be hidden: a frame has no eye. */
export function designSelectionHiding(workspaceId: string): DesignSelectionHiding | null {
  const space = useDesignRuntimeStore.getState().byWorkspace[workspaceId], { selectedTargets } = designWorkspaceView(workspaceId);
  const layers = selectedTargets.flatMap(({ frame, nodeId }) => {
    const runtime = space?.frames[frame], details = nodeId ? runtime?.detailsByNode[nodeId] : undefined;
    return details && runtime?.snapshot?.frame.oid !== nodeId ? [{ frame, nodeId: nodeId!, details }] : [];
  });
  if (!space || !layers.length || layers.length !== selectedTargets.length) return null;
  const hidden = layers.every(({ details }) => details.hiddenBy === "self");
  return {
    hidden,
    async toggle() {
      const done = await Promise.allSettled(layers.map(({ frame, nodeId, details }) => setDesignNodeVisibility({
        workspaceId, folder: space.folder, frame, sourceVersion: details.sourceVersion, nodeId, visible: hidden,
      })));
      const failed = done.find((result) => result.status === "rejected");
      if (failed) toast.error(`Couldn’t ${hidden ? "show" : "hide"} the layer`, { description: errorMessage(failed.reason) });
    },
  };
}
