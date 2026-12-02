import type { MessageDesignFrame } from "@zeros/protocol/agent-messages";
import { normalizeDesignPagesSnapshot } from "@zeros/protocol/design-pages";
import {
  designFrame,
  type DesignWorkspaceSnapshotWire,
} from "../../platform/git";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import {
  peekLiveWorkspaceUnion,
  peekWorkspacesFor,
} from "../../state/use-projects";
import { findWorkspaceForFolder } from "../../state/workspace-resolution";
import { useWorkspaceStore } from "../../state/store";
import {
  selectChatToRestoreForFolder,
  workbenchScopeForFolder,
  workbenchScopeKey,
} from "../../state/workspace-store";
import { requestWorkbenchReveal } from "../../shell/workbench/workbench-visibility-controller";
import { designFrameViews } from "../design-workspace/state/design-frame-view";
import { designRuntimeFrameState } from "../design-workspace/state/design-runtime-store";
import { designLayerPathNodes } from "../design-workspace/design-layer-tree";
import {
  designFrameDocumentCache,
  designFrameDocumentKey,
  fetchDesignFrameDocument,
  DESIGN_FRAME_DOCUMENT_MAX_AGE_MS,
  designWorkspaceSnapshotCache,
  warmDesignWorkspaceSnapshot,
} from "../design-workspace/state/design-workspace-cache";
import { isDesignWorkspaceBootPreview } from "../design-workspace/state/design-workspace-boot-cache";
import { useDesignWorkspaceUiStore } from "../design-workspace/state/design-workspace-ui";
import type { DesignDirectoryListingWire } from "../../platform/bridge/design-bridge";
import { bridgeDesignListDirectories } from "../../platform/bridge/design-bridge";
import { getActiveBridge } from "../../platform/bridge/active-bridge";
import { designDirectoryListingCache } from "../../state/read-caches";

export function resolveFrameJump(
  items: readonly MessageDesignFrame[],
  snapshot: DesignWorkspaceSnapshotWire,
) {
  const first = items[0];
  if (!first || snapshot.directoryId !== first.directoryId) return null;
  const page = normalizeDesignPagesSnapshot(snapshot).pages.find(
    (candidate) => candidate.id === first.pageId,
  );
  if (!page) return null;
  const files = new Set(page.frameFiles);
  const frames = designFrameViews(snapshot).filter((frame) =>
    files.has(frame.file),
  );
  const targets = items.flatMap((item) => {
    if (
      item.workspaceId !== first.workspaceId ||
      item.directoryId !== first.directoryId ||
      item.pageId !== page.id
    )
      return [];
    const frame = frames.find((candidate) =>
      item.frameId
        ? candidate.frameId === item.frameId
        : candidate.file === item.frame,
    );
    if (!frame) return [];
    return [
      { frame: frame.file, ...(item.nodeId ? { nodeId: item.nodeId } : {}) },
    ];
  });
  return targets.length
    ? {
        pageId: page.id,
        targets,
        camera: targets.length > 1 ? ("fit" as const) : ("center" as const),
      }
    : null;
}

/** A destination in another registered directory is inactive, not missing:
 * opening it switches folders the way the directory menu does. */
export function inactiveFrameDirectory(
  items: readonly MessageDesignFrame[],
  snapshot: Pick<DesignWorkspaceSnapshotWire, "directoryId">,
  listing: Pick<DesignDirectoryListingWire, "directoryIds">,
): { directory: string; directoryId: string } | null {
  const first = items[0];
  if (!first || snapshot.directoryId === first.directoryId) return null;
  const directory = Object.entries(listing.directoryIds ?? {}).find(([, id]) => id === first.directoryId)?.[0];
  return directory ? { directory, directoryId: first.directoryId } : null;
}

export async function warmInactiveFrameDirectory(cwd: string, items: readonly MessageDesignFrame[]) {
  const first = items[0];
  if (!first || !ownerFor(cwd, first.workspaceId)) return null;
  const snapshot = await warmDesignWorkspaceSnapshot(first.workspaceId);
  if (!snapshot || snapshot.directoryId === first.directoryId) return null;
  const listing = await designDirectoryListingCache.load(first.workspaceId, async () => {
    const bridge = getActiveBridge();
    if (!bridge) throw new Error("Not connected to the Zeros engine yet.");
    return bridgeDesignListDirectories(bridge, first.workspaceId);
  }, { maxAgeMs: 10_000 });
  return inactiveFrameDirectory(items, snapshot, listing);
}

/** Switch to the pill's directory, then resolve and open its frames there. */
export async function openInactiveFrameJump(
  cwd: string,
  items: readonly MessageDesignFrame[],
  target: { directory: string; directoryId: string },
): Promise<boolean> {
  const workspace = ownerFor(cwd, items[0]!.workspaceId);
  if (!workspace) return false;
  const { activateDesignDirectory } = await import("../design-workspace/design-directory-menu");
  if (!(await activateDesignDirectory(workspace, target.directory, target.directoryId))) return false;
  const jump = await warmFrameJump(cwd, items);
  return jump ? openFrameJump(cwd, items[0]!, jump) : false;
}

function ownerFor(cwd: string, workspaceId: string) {
  if (isCloudWorkspace(cwd)) return null;
  const workspace = findWorkspaceForFolder(
    cwd,
    peekLiveWorkspaceUnion().sort((a, b) => b.path.length - a.path.length),
  );
  return workspace?.placement !== "cloud" &&
    workspace?.id === workspaceId &&
    peekWorkspacesFor(workspace.repoSlug)?.some((row) => row.id === workspaceId)
    ? workspace
    : null;
}

/** Validate layer identities from an exact-generation runtime or the composed
 * document. A hidden page need not mount an iframe to resolve its destination. */
export async function warmFrameJump(
  cwd: string,
  items: readonly MessageDesignFrame[],
) {
  const first = items[0];
  if (!first || !ownerFor(cwd, first.workspaceId)) return null;
  const snapshot = await warmDesignWorkspaceSnapshot(first.workspaceId);
  if (!snapshot || isDesignWorkspaceBootPreview(snapshot)) return null;
  const jump = resolveFrameJump(items, snapshot);
  if (!jump) return null;
  const frames = designFrameViews(snapshot);
  const documents = new Map<string, Promise<DocumentFragment | null>>();
  const surviving = await Promise.all(
    jump.targets.map(async (target) => {
      if (!target.nodeId) return target;
      const runtime = designRuntimeFrameState(first.workspaceId, target.frame);
      const frame = frames.find((frame) => frame.file === target.frame);
      if (
        runtime?.snapshot?.tree &&
        runtime.sourceVersion === frame?.sourceVersion &&
        designLayerPathNodes(runtime.snapshot.tree, target.nodeId).length
      )
        return target;
      let document = documents.get(target.frame);
      if (!document) {
        const key =
          frame?.sourceVersion &&
          designFrameDocumentKey(
            first.workspaceId,
            frame.file,
            frame.sourceVersion,
          );
        const read = key
          ? designFrameDocumentCache.load(
              key,
              () => fetchDesignFrameDocument(key),
              {
                maxAgeMs: DESIGN_FRAME_DOCUMENT_MAX_AGE_MS,
              },
            )
          : designFrame(first.workspaceId, target.frame);
        document = read
          .then((result) => {
            const template = window.document.createElement("template");
            template.innerHTML = result.srcDoc;
            return template.content;
          })
          .catch(() => null);
        documents.set(target.frame, document);
      }
      return (await document)?.querySelector(
        `[data-oid="${CSS.escape(target.nodeId)}"]`,
      )
        ? target
        : null;
    }),
  );
  const targets = surviving.filter((target) => target !== null);
  if (!targets.length) return null;
  return { snapshot, pageId: jump.pageId, targets };
}

export function openFrameJump(
  cwd: string,
  item: MessageDesignFrame,
  jump: NonNullable<Awaited<ReturnType<typeof warmFrameJump>>>,
) {
  const workspace = ownerFor(cwd, item.workspaceId);
  const shell = useWorkspaceStore.getState();
  if (!workspace) return false;
  if (
    designWorkspaceSnapshotCache.peekSnapshot(workspace.id).data !==
    jump.snapshot
  )
    return false;
  const ui = useDesignWorkspaceUiStore.getState();
  ui.bindPages(
    workspace.id,
    item.directoryId,
    normalizeDesignPagesSnapshot(jump.snapshot).pages,
  );
  ui.setActivePage(workspace.id, jump.pageId, item.directoryId, { user: true });
  ui.setSelectedTargets(workspace.id, jump.targets, {
    activeFrame: jump.targets[0].frame,
    focusCanvas: true,
  });
  let scope = workbenchScopeKey(shell);
  if (
    scope !== workbenchScopeForFolder(cwd) &&
    scope !== workbenchScopeForFolder(workspace.path)
  ) {
    shell.dispatch({
      type: "OPEN_WORKSPACE",
      folder: workspace.path,
      repoRoot: workspace.repoRoot,
      chatId: selectChatToRestoreForFolder(shell, workspace.path),
    });
    scope = workbenchScopeForFolder(workspace.path);
  }
  shell.dispatch({
    type: "ADD_WORKBENCH_TAB",
    scope,
    tab: { id: "design", type: "design", title: "Design" },
  });
  requestWorkbenchReveal();
  return true;
}
