import { useCallback } from "react";

import {
  useActiveWorkbenchTabId,
  useWorkbenchTabs,
  useWorkspaceDispatch,
  useWorkspaceStore,
} from "@/renderer/state/store";
import { workbenchScopeKey } from "@/renderer/state/workspace-store";
import { openPage, planBrowserOpen, type BrowserOpenOptions } from "./open-page";
import { isLoopbackUrl } from "./tabs/localhost-url";
import { handleWorkspaceLoopback } from "../../platform/workspace-links";
import { workspacePreviewAvailable } from "../../platform/cloud-workspace-access";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { hasCloudWorkspaceAccountAccess, useCloudWorkspaceAccountAccess } from "../../features/team/cloud-workspace-account-access";
import type { BrowserPreviewSource } from "./tab-model";
import type { ExecutionBoundaryPortsSnapshot } from "@zeros/protocol/containment";
import { cloudWorkspaceCanEdit } from "../../state/use-cloud-workspace-can-edit";

/** Open/focus a Browser in the active workspace. Returns false only when a URL
 * fails the browser trust boundary, allowing callers to preserve a fallback. */
export function useOpenBrowserInWorkbench(
  onReveal?: () => void,
): (options?: BrowserOpenOptions) => boolean {
  const tabs = useWorkbenchTabs();
  const activeId = useActiveWorkbenchTabId();
  const scope = useWorkspaceStore(workbenchScopeKey);
  const dispatch = useWorkspaceDispatch();
  return useCallback(
    (options?: BrowserOpenOptions) => {
      const action = planBrowserOpen(tabs, activeId, options, scope);
      if (!action) return false;
      dispatch(action);
      onReveal?.();
      return true;
    },
    [activeId, dispatch, onReveal, scope, tabs],
  );
}

/** A retained chat must never open its preview in a different workspace. */
export function useOpenChatPreviewInWorkbench(): (cwd: string | undefined, url: string, agent?: { chatId: string; executionId?: string; ports?: ExecutionBoundaryPortsSnapshot }) => boolean {
  const cloudPreviews = useCloudWorkspaceAccountAccess();
  return useCallback((cwd, url, agent) => {
    if (!cwd || !isLoopbackUrl(url)) return false;
    if (!workspacePreviewAvailable(cwd)) return handleWorkspaceLoopback(cwd, url);
    const cloud = isCloudWorkspace(cwd);
    // Consume cloud-local URLs even when unavailable; the OS must never open
    // them against a coincidental listener on this Mac.
    if (cloud && (!cloudPreviews || !hasCloudWorkspaceAccountAccess(parseCloudWorkspaceKey(cwd)?.organizationId) || !cloudWorkspaceCanEdit(cwd))) return true;
    let previewSource: BrowserPreviewSource | undefined;
    if (cloud) {
      const parsed = new URL(url);
      const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
      const listener = agent?.ports?.ports.find(candidate => candidate.port === port);
      if (!agent?.executionId || !listener) return true;
      previewSource = { chatId: agent.chatId, port, executionId: agent.executionId, portId: listener.id };
    }
    return openPage(cwd, { url, previewSource });
  }, [cloudPreviews]);
}
