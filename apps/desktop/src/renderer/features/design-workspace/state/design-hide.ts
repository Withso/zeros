// PURPOSE: Hide and Show for what is selected: the same as the eye of its rows
// in Layers. It changes only what the canvas shows, never the file.

import type { DesignRuntimeTreeNode } from "@zeros/protocol/design-runtime";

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

/** What a toggle still on its way leaves, so that a second press goes back. */
const underway = new Map<string, { layers: string; hidden: boolean; done: Promise<unknown> }>();

/** Whether a layer is hidden itself. A new document of the frame has its tree
 * a moment before the details of the selected layers. */
function hiddenInTree(nodes: readonly DesignRuntimeTreeNode[], nodeId: string, shown = true): boolean | null {
  for (const node of nodes) {
    const hidden = node.oid === nodeId ? shown && !node.visible : hiddenInTree(node.children, nodeId, node.visible);
    if (hidden !== null) return hidden;
  }
  return null;
}

/** Null without a layer that can be hidden: a frame has no eye. */
export function designSelectionHiding(workspaceId: string): DesignSelectionHiding | null {
  const space = useDesignRuntimeStore.getState().byWorkspace[workspaceId], { selectedTargets } = designWorkspaceView(workspaceId);
  const layers = selectedTargets.flatMap(({ frame, nodeId }) => {
    const runtime = space?.frames[frame], details = nodeId ? runtime?.detailsByNode[nodeId] : undefined;
    const itself = details ? details.hiddenBy === "self" : nodeId ? hiddenInTree(runtime?.snapshot?.tree ?? [], nodeId) : null;
    return runtime && itself !== null && runtime.snapshot?.frame.oid !== nodeId
      ? [{ frame, nodeId: nodeId!, hidden: itself, sourceVersion: details?.sourceVersion ?? runtime.sourceVersion ?? "" }] : [];
  });
  if (!space || !layers.length || layers.length !== selectedTargets.length) return null;
  const key = layers.map(({ frame, nodeId }) => `${frame}#${nodeId}`).join(), before = underway.get(workspaceId);
  const hidden = before?.layers === key ? before.hidden : layers.every((layer) => layer.hidden);
  return {
    hidden,
    async toggle() {
      const saves = (async () => {
        await before?.done;
        return Promise.allSettled(layers.map(({ frame, nodeId, sourceVersion }) => setDesignNodeVisibility({
          workspaceId, folder: space.folder, frame, sourceVersion, nodeId, visible: hidden,
        })));
      })();
      const mine = { layers: key, hidden: !hidden, done: saves };
      underway.set(workspaceId, mine);
      const done = await saves;
      if (underway.get(workspaceId) === mine) underway.delete(workspaceId);
      const failed = done.find((result) => result.status === "rejected");
      if (failed) toast.error(`Couldn’t ${hidden ? "show" : "hide"} the layer`, { description: errorMessage(failed.reason) });
    },
  };
}
