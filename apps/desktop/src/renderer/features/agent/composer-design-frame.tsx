import { cloudDesignRepositoryFolder, cloudDesignTarget } from "../../platform/bridge/direct-design";
import { textFileAttachment } from "./composer-editor/attachment-io";
import { visibleCloudSelection } from "../design-workspace/state/visible-design-canvas";
import type { MessageDesignFrame } from "@zeros/protocol/agent-messages";
import { DesignFramePill, framePillText } from "./design-frame-pill";
import { useCallback, useMemo, useReducer, useSyncExternalStore } from "react";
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
  const items: MessageDesignFrame[] = [];
  for (const target of view.selectedTargets) {
    const frame = canvas.frames.find(candidate => candidate.file === target.frame);
    if (!frame) continue;
    let label = frame.title;
    if (target.nodeId) {
      const runtime = designRuntimeFrameState(workspace.id, frame.file);
      const tree = runtime?.sourceVersion === frame.sourceVersion ? runtime?.snapshot?.tree : undefined;
      const layer = tree && designLayerPathNodes(tree, target.nodeId).at(-1);
      label += ` / ${layer?.layerName || layer?.name || target.nodeId}`;
    }
    const item = { workspaceId: workspace.id, directoryId: canvas.directoryId, pageId: canvas.pageId ?? "main",
      frameId: frame.frameId, frame: target.frame, nodeId: target.nodeId, label, pageTitle: canvas.pageTitle };
    items.push(item);
    targets.push({ ...item, pageId: canvas.pageId, revision: frame.sourceVersion, intent: "design", placement: "local",
      organizationId: workspace.organizationId ?? null, ownerRevision: view.ownerRevision ?? 0, selectionEvent: view.selectionEvent });
  }
  if (!targets.length) return null;
  const key = JSON.stringify([workspace.id, canvas.directoryId, canvas.pageId, view.ownerRevision, view.selectionEvent,
    items.map(item => [item.frameId, item.frame, item.nodeId])]);
  return { key, selection: targets.length === 1 ? targets[0] : targets, items, ...framePillText(items) };
}

function cloudSelection(cwd: string) {
  const selected = visibleCloudSelection.getState().selection;
  if (!selected || selected.cwd !== cwd || !selected.items.length) return null;
  const target = cloudDesignTarget(cwd);
  if (target?.key !== selected.owner || !target.repositories.includes(selected.repository)) return null;
  const { owner, repository, directory, revision, items } = selected;
  const key = JSON.stringify([owner, repository, directory, revision, items.map(item => [item.pageId, item.frameId, item.nodeId])]);
  return { key, selection: null, items, ...framePillText(items), cloud: selected };
}

export function useComposerDesignFrame({ cwd, active, messageOwner }: { cwd?: string; active: boolean; messageOwner?: string }) {
  const localCwd = active && cwd && !isCloudWorkspace(cwd) ? cwd : undefined;
  const cloudCwd = active && cwd && isCloudWorkspace(cwd) ? cwd : undefined;
  const project = useProjectForFolder(localCwd);
  const slug = localCwd ? project?.repoSlug : undefined;
  useWorkspacesFor(slug ?? null);
  const dismissal = useMemo<{ cwd?: string; messageOwner?: string; key?: string }>(() => ({ cwd, messageOwner }), [cwd, messageOwner]);
  const [, redraw] = useReducer(count => count + 1, 0);
  const current = useCallback(() => cloudCwd ? cloudSelection(cloudCwd) :
    localCwd && slug ? currentSelection(localCwd, slug) : null, [cloudCwd, localCwd, slug]);
  const subscribe = useCallback((notify: () => void) => {
    if (cloudCwd) return visibleCloudSelection.subscribe(notify);
    if (!slug) return () => {};
    const canvas = visibleDesignCanvas.subscribe(notify);
    const selection = useDesignWorkspaceUiStore.subscribe((next, previous) => {
      const id = visibleDesignCanvas.getState().canvas?.workspace.id;
      if (!id) return;
      const current = next.byWorkspace[id];
      const before = previous.byWorkspace[id];
      if (current?.selectionEvent !== before?.selectionEvent || current?.selectedTargets !== before?.selectedTargets || current?.directoryId !== before?.directoryId ||
          current?.activePageId !== before?.activePageId) notify();
    });
    const runtime = useDesignRuntimeStore.subscribe((next, previous) => {
      const id = visibleDesignCanvas.getState().canvas?.workspace.id;
      if (!id || next.byWorkspace[id]?.frames === previous.byWorkspace[id]?.frames) return;
      if (designWorkspaceView(id).selectedTargets.some(target => target.nodeId &&
        next.byWorkspace[id]?.frames[target.frame]?.snapshot?.tree !== previous.byWorkspace[id]?.frames[target.frame]?.snapshot?.tree)) notify();
    });
    return () => { canvas(); selection(); runtime(); };
  }, [slug, cloudCwd]);
  const read = useCallback(() => {
    const value = current();
    return value && value.key !== dismissal.key ? value : null;
  }, [current, dismissal]);
  const signature = useCallback(() => {
    const value = read();
    return value ? JSON.stringify([value.key, value.tooltip]) : null;
  }, [read]);
  const version = useSyncExternalStore(subscribe, signature, signature);
  const pill = useMemo(() => version === null ? null : read(), [read, version]);
  const capture = useCallback(() => read()?.selection ?? null, [read]);
  const captureCloud = useCallback(() => {
    const value = read();
    if (!value || !("cloud" in value)) return;
    const { cwd, repository, revision, items } = value.cloud;
    const folder = cloudDesignRepositoryFolder(cwd, repository);
    const directory = folder ? folder + "/" + value.cloud.directory : value.cloud.directory;
    // Freeze the visible selection on Send. Queued delivery must never read
    // another tab or include page HTML, a server URL or an access grant.
    const text = [
      "Selected Design source in the VM checkout. Read this directory's rules.md and current files before editing.",
      "Preserve stable frame IDs. Edit Design source unless the user asks for application code.",
      JSON.stringify({ repository, directory, canvasRevision: revision,
        targets: items.map(({ directoryId, pageId, frame, frameId, nodeId }) =>
          ({ directoryId, pageId, source: directory + "/" + frame, frameId, nodeId })) }),
    ].join("\n");
    let attachment: ReturnType<typeof textFileAttachment> | undefined;
    return Object.assign(async () => {
      attachment ??= textFileAttachment("design-selection.md", text, "att-design-context-" + crypto.randomUUID());
      return [attachment];
    }, { automaticDesign: true });
  }, [read]);
  const dismiss = () => { dismissal.key = pill?.key; redraw(); };
  const sent = useCallback(() => {
    if (!dismissal.key) return;
    delete dismissal.key;
    redraw();
  }, [dismissal]);
  return { pill, capture, captureCloud, dismiss, sent };
}

export function ComposerDesignFramePill({ context, cwd }: { context: ReturnType<typeof useComposerDesignFrame>; cwd?: string | null }) {
  return context.pill && <DesignFramePill items={context.pill.items} cwd={cwd} onDismiss={context.dismiss} />;
}
