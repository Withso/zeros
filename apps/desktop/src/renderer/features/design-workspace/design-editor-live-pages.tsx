import React, { useCallback, useRef, useState } from "react";
import { DESIGN_LIMITS, type DesignLiveInput } from "@zeros/protocol/cloud-design";
import type { DesignCanvasLiveItem } from "@zeros/protocol/design-canvas-items";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { cloudDesignRepository, directDesignCatalog, directDesignLive } from "../../platform/bridge/direct-design";
import { DesignVmLivePages } from "./design-canvas-live-page";

type Props = React.PropsWithChildren<{ workspaceId: string; directoryId: string | undefined; pageId: string; select(id: string | null): void }>;
type Registration = { directory: string; revision: string };

/** The editor's live pages. A cloud checkout's page runs on its VM, whose localhost is not this Mac's: it is shown as
 * the VM's browser captures it, over the Design socket's preview, as the picture canvas shows it. Local pages keep
 * their own webviews. */
export function DesignEditorLivePages(props: Props) {
  return isCloudWorkspace(props.workspaceId) ? <CloudLivePages {...props} /> : <>{props.children}</>;
}

function CloudLivePages({ workspaceId, directoryId, pageId, select, children }: Props) {
  const [features, setFeatures] = useState({ interactive: false, liveApp: false });
  // The VM checks every capture against the canvas file it read: one catalog read names it until it changes.
  const registration = useRef<{ key: string; value: Promise<Registration> }>();
  const read = useCallback(async (item: DesignCanvasLiveItem, signal: AbortSignal, input?: DesignLiveInput) => {
    const target = cloudDesignRepository(workspaceId);
    if (!target || !directoryId) throw new Error("Design unavailable for this workspace.");
    const key = JSON.stringify([target.folder, target.repository, directoryId]);
    const resolve = () => {
      // Shared by every page on the canvas, so no one read's cancellation ends it.
      const value = directDesignCatalog(target.folder, target.repository, AbortSignal.timeout(DESIGN_LIMITS.timeoutMs)).then(catalog => {
        const next = { interactive: catalog.interaction === true, liveApp: catalog.liveApp === true };
        setFeatures(current => current.interactive === next.interactive && current.liveApp === next.liveApp ? current : next);
        const entry = catalog.directories.find(candidate => candidate.directoryId === directoryId);
        if (!entry) throw new Error("The Design directory changed. Refresh and try again.");
        return { directory: entry.directory, revision: entry.revision };
      });
      registration.current = { key, value };
      value.catch(() => { if (registration.current?.value === value) registration.current = undefined; });
      return value;
    };
    for (let attempt = 0; ; attempt++) {
      const pending = registration.current?.key === key ? registration.current.value : resolve();
      const { directory, revision } = await pending;
      signal.throwIfAborted();
      try {
        return await directDesignLive(target.folder, { repository: target.repository, directory, directoryId, revision, pageId,
          itemId: item.id, url: item.url, ...(input ? { input } : {}) }, signal);
      } catch (error) {
        // The VM refuses a capture before acting on it when the canvas changed since: read its registration again, once.
        if (attempt > 0 || (error as { code?: unknown }).code !== "conflict") throw error;
        if (registration.current?.value === pending) registration.current = undefined;
      }
    }
  }, [workspaceId, directoryId, pageId]);
  return (
    <DesignVmLivePages read={read} interactive={features.interactive} liveApp={features.liveApp} watch={features.liveApp} select={select}>
      {children}
    </DesignVmLivePages>
  );
}
