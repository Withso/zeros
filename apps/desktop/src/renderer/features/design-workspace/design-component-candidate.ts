import { designLayerDisplayName, designFrameComponentPresentation, isDesignComponentPartNodeId } from "./state/design-component-parts";
import { designFrameViews, designPresentedFrame } from "./state/design-frame-view";
import { useDesignRuntimeStore } from "./state/design-runtime-store";
import { designWorkspaceSnapshotCache } from "./state/design-workspace-cache";
import { designWorkspaceView } from "./state/design-workspace-ui";
import type { designCreateComponentBrief } from "./design-agent-brief";

/** The one frame or layer that is selected, when it can become a main
 * component: no text on its own, and not part of a component already. */
export function designComponentCandidate(workspaceId: string): Parameters<typeof designCreateComponentBrief>[0] | null {
  const [target, ...others] = designWorkspaceView(workspaceId).selectedTargets;
  const snapshot = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
  if (!target || others.length || !snapshot?.directory) return null;
  const views = designFrameViews(snapshot), frame = designPresentedFrame(views.find(({ file }) => file === target.frame));
  if (!frame || frame.kind === "text" || frame.component || designFrameComponentPresentation(frame)) return null;
  const subject = { directory: snapshot.directory, file: frame.file, title: frame.title };
  if (!target.nodeId) return subject;
  if (isDesignComponentPartNodeId(target.nodeId) || Object.hasOwn(frame.instances?.hosts ?? {}, target.nodeId)) return null;
  const node = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames[frame.file]?.detailsByNode[target.nodeId];
  const name = node && designLayerDisplayName(frame, node, (file) => views.find((view) => view.file === file)?.title);
  return { ...subject, layer: { id: target.nodeId, name: name ?? "the selected layer" } };
}
