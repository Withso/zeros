import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../../platform/git";
import {
  cloudDesignTarget, directDesignLibrary, directDesignInspection, directDesignPlayback, directDesignBoard, directDesignLive, directDesignCatalog, directDesignLayers, directDesignPicture, directDesignPreview, directDesignSheet,
} from "../../platform/bridge/direct-design";
import type { CloudDesignEngineState } from "../../platform/bridge/direct-design-engine";
import type { DesignPreviewClient } from "./design-preview-client";
import type { DesignLayoutAction } from "./design-layout-values";

/** The inspector and Code share one selection owner. Local can preview in a
 * resident document. Measured selections stage changes until an explicit save. */
export interface DesignStyleClient {
  onCommitStyles(styles: Record<string, string | null>, perNode?: (id: string) => Record<string, string | null>): Promise<void>;
  onLayoutAction(action: DesignLayoutAction): Promise<void>;
  onPreviewStyles?(styles: Record<string, string | null>): Promise<void>;
  onCancelStylePreview?(): Promise<void>;
}


function cloudPreviewClient(folder: string, owner: string, repository: string): DesignPreviewClient {
  return {
    identity: { owner, repository },
    library: (action, signal) => directDesignLibrary(folder, repository, action, signal),
    inspect: (target, signal) => directDesignInspection(folder, { ...target, repository }, signal),
    play: (target, signal) => directDesignPlayback(folder, { ...target, repository }, signal),
    live: (target, signal) => directDesignLive(folder, { ...target, repository }, signal),
    board: (target, signal) => directDesignBoard(folder, { ...target, repository }, signal),
    layers: (target, signal, edit) => directDesignLayers(folder, { ...target, repository }, signal, edit),
    catalog: signal => directDesignCatalog(folder, repository, signal),
    image: (target, signal, known) => directDesignPreview(folder, { ...target, repository }, signal, known),
    pictures(target, pageId) {
      const scope = { ...target, repository };
      return {
        cacheKey: JSON.stringify([owner, repository, target.directory, target.directoryId, target.revision, pageId]),
        read: (item, signal, known) => directDesignPicture(folder, {
          ...scope, frameId: item.file, maxDimension: item.edge,
        }, signal, known),
        readSheet: (items, maxDimension, signal) => directDesignSheet(folder, {
          ...scope, items, maxDimension,
        }, signal),
      };
    },
  };
}


export interface DesignPreviewHost {
  kind: "preview";
  owner: string;
  folder: string;
  repositories: readonly string[];
  open(repository: string): DesignPreviewClient;
}

export type DesignWorkspaceClient =
  | { kind: "editor"; workspace: Workspace; folder: string }
  /** A cloud checkout's Design socket is opening, or did not open (`failed`, until Retry). */
  | { kind: "connecting"; owner: string; folder: string; failed: boolean }
  | DesignPreviewHost;

/** Resolve capabilities before mounting any Local effect. A retained Cloud
 * slot without its exact current owner must never fall through to Local. */
export function designWorkspaceClient(
  workspace: Workspace,
  folder: string,
  previewKey?: string,
  engine: CloudDesignEngineState = "unavailable",
): DesignWorkspaceClient | null {
  if (isRemoteDestinationValue(folder) || isRemoteDestinationValue(workspace.path)) return null;
  if (!isCloudWorkspace(folder) && !isCloudWorkspace(workspace.path)) return { kind: "editor", workspace, folder };
  if (!previewKey || folder !== workspace.path) return null;
  const target = cloudDesignTarget(folder);
  if (!target || target.key !== previewKey) return null;
  // The VM runs the desktop's own Design engine: the same Design tab as Local, its requests on the Design socket.
  if (engine === "ready") return { kind: "editor", workspace, folder };
  if (engine === "connecting" || engine === "failed") return { kind: "connecting", owner: target.key, folder, failed: engine === "failed" };
  return {
    kind: "preview",
    owner: target.key,
    folder,
    repositories: target.repositories,
    open: repository => cloudPreviewClient(folder, target.key, repository),
  };
}
