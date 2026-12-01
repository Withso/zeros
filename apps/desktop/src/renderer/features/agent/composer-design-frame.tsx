import { useCallback, useSyncExternalStore } from "react";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { peekWorkspacesFor, useProjectForFolder, useWorkspacesFor } from "../../state/use-projects";
import { findWorkspaceForFolder } from "../../state/workspace-resolution";
import { designWorkspaceView, useDesignWorkspaceUiStore } from "../design-workspace/state/design-workspace-ui";
import { visibleDesignCanvas } from "../design-workspace/state/visible-design-canvas";
import { designRuntimeFrameState, useDesignRuntimeStore } from "../design-workspace/state/design-runtime-store";
import { designLayerPathNodes } from "../design-workspace/design-layer-tree";
import type { DesignFrameAttachmentTarget } from "./design-frame-attachment";

function currentSelection(cwd: string, repoSlug: string) {
  const canvas = visibleDesignCanvas.getState().canvas;
  if (!canvas) return null;
  const workspace = findWorkspaceForFolder(cwd, peekWorkspacesFor(repoSlug) ?? []);
  if (!workspace || workspace.placement === "cloud" || workspace.id !== canvas.workspace.id ||
      workspace.path !== canvas.workspace.path || workspace.organizationId !== canvas.workspace.organizationId)
    return null;
  const view = designWorkspaceView(workspace.id);
  if (!view.selectedTargets.length || canvas.directoryId !== view.directoryId || canvas.pageId !== view.activePageId)
    return null;
  const targets: DesignFrameAttachmentTarget[] = [];
  let label: string | undefined;
  for (const target of view.selectedTargets) {
    const frame = canvas.frames.find(candidate => candidate.file === target.frame);
    if (!frame) continue;
    targets.push({ ...target, workspaceId: workspace.id, directoryId: canvas.directoryId, pageId: canvas.pageId,
      frameId: frame.frameId, revision: frame.sourceVersion, intent: "design", placement: "local",
      organizationId: workspace.organizationId ?? null, ownerRevision: view.ownerRevision ?? 0,
      selectionEvent: view.selectionEvent });
    if (label !== undefined) continue;
    label = frame.title;
    if (target.nodeId) {
      const runtime = designRuntimeFrameState(workspace.id, frame.file);
      const tree = runtime?.sourceVersion === frame.sourceVersion ? runtime?.snapshot?.tree : undefined;
      const layer = tree && designLayerPathNodes(tree, target.nodeId).at(-1);
      label += ` / ${layer?.layerName || layer?.name || target.nodeId}`;
    }
  }
  if (!targets.length) return null;
  const name = targets.length === 1 ? label : `${label} +${targets.length - 1}`;
  return { selection: targets.length === 1 ? targets[0] : targets, hint: [name, canvas.pageTitle].filter(Boolean).join(" · ") };
}

export function useComposerDesignFrame({ cwd, active }: { cwd?: string; active: boolean }) {
  const localCwd = active && cwd && !isCloudWorkspace(cwd) ? cwd : undefined;
  const project = useProjectForFolder(localCwd);
  const slug = localCwd ? project?.repoSlug : undefined;
  useWorkspacesFor(slug ?? null);
  const read = useCallback(() => localCwd && slug ? currentSelection(localCwd, slug) : null, [localCwd, slug]);
  const subscribe = useCallback((notify: () => void) => {
    if (!slug) return () => {};
    const canvas = visibleDesignCanvas.subscribe(notify);
    const selection = useDesignWorkspaceUiStore.subscribe((next, previous) => {
      const id = visibleDesignCanvas.getState().canvas?.workspace.id;
      if (!id) return;
      const current = next.byWorkspace[id];
      const before = previous.byWorkspace[id];
      if (current?.selectedTargets !== before?.selectedTargets || current?.directoryId !== before?.directoryId ||
          current?.activePageId !== before?.activePageId) notify();
    });
    const runtime = useDesignRuntimeStore.subscribe((next, previous) => {
      const id = visibleDesignCanvas.getState().canvas?.workspace.id;
      if (!id || next.byWorkspace[id]?.frames === previous.byWorkspace[id]?.frames) return;
      if (designWorkspaceView(id).selectedTargets.some(target => target.nodeId &&
        next.byWorkspace[id]?.frames[target.frame]?.snapshot?.tree !== previous.byWorkspace[id]?.frames[target.frame]?.snapshot?.tree)) notify();
    });
    return () => { canvas(); selection(); runtime(); };
  }, [slug]);
  const hint = useSyncExternalStore(subscribe, () => read()?.hint ?? null, () => read()?.hint ?? null);
  const capture = useCallback(() => read()?.selection ?? null, [read]);
  return { hint, capture };
}

export function ComposerDesignFrameHint({ hint }: { hint: string }) {
  return <p data-composer-design-hint="" className="text-fg3 truncate py-1 text-3xxs">{hint}</p>;
}
