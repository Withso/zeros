import { useCallback, useSyncExternalStore } from "react";
import { CODE_REVIEW_DELETE_CAPABILITY, CODE_REVIEW_FILE_EDIT_CAPABILITY } from "@zeros/protocol/code-review";
import { cloudTargetForValue, cloudWorkspaceKey, type CloudWorkspaceTarget } from "./cloud-workspace-key";
import { hasCloudGithubPrCapability } from "../cloud-github-pr-capability";
import { getActiveBridge, onActiveBridgeChange } from "./active-bridge";
import { namesRemote } from "./cloud-runtime-wire";
import { WorkspaceRuntimeClient } from "./workspace-runtime-client";

type ReviewContext = { cwd?: string | null; workspaceId?: string | null };
/** A native id beside a cloud folder cannot select a Local review store. Another computer keeps no comments. */
export function codeReviewTarget({ cwd, workspaceId }: ReviewContext): CloudWorkspaceTarget | null | false {
  if (namesRemote(cwd) || namesRemote(workspaceId)) return false;
  try {
    const folder = cloudTargetForValue(cwd), workspace = cloudTargetForValue(workspaceId);
    if (folder && workspaceId && !workspace || workspace && cwd && !folder) return false;
    if (folder && workspace && cloudWorkspaceKey(folder) !== cloudWorkspaceKey(workspace)) return false;
    return workspace ?? folder;
  } catch { return false; }
}

export function codeReviewAvailable(context: ReviewContext, capability = "code-review-v1"): boolean {
  const target = codeReviewTarget(context);
  if (target === false) return false;
  if (!target && capability !== CODE_REVIEW_DELETE_CAPABILITY && capability !== CODE_REVIEW_FILE_EDIT_CAPABILITY) return true;
  return getActiveBridge()?.supportsEngineCapability?.(
    capability, target ? cloudWorkspaceKey(target) : undefined,
  ) === true;
}

export function useCodeReviewAvailable({ cwd, workspaceId }: ReviewContext, active: boolean, capability?: typeof CODE_REVIEW_DELETE_CAPABILITY | typeof CODE_REVIEW_FILE_EDIT_CAPABILITY): boolean {
  const subscribe = useCallback((listener: () => void) => {
    const target = codeReviewTarget({ cwd, workspaceId });
    if (!active || target === false || (!target && !capability)) return () => {};
    let stop = () => {};
    const attach = (bridge: ReturnType<typeof getActiveBridge>) => {
      stop();
      const ready = bridge?.on("ENGINE_READY", listener);
      const status = target && bridge instanceof WorkspaceRuntimeClient
        ? bridge.onWorkspaceStatusChange(cloudWorkspaceKey(target), listener)
        : bridge?.onStatusChange?.(listener);
      stop = () => { ready?.(); status?.(); };
      listener();
    };
    attach(getActiveBridge());
    const changed = onActiveBridgeChange(attach);
    return () => { stop(); changed(); };
  }, [cwd, workspaceId, active, capability]);
  const snapshot = useCallback(() => codeReviewAvailable({ cwd, workspaceId }, capability), [cwd, workspaceId, capability]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Published GitHub discussions are independent of private workspace comments. A workspace on another computer has neither. */
export function githubReviewAvailable({ cwd, workspaceId }: { cwd?: string | null; workspaceId?: string | null }): boolean {
  if (namesRemote(cwd) || namesRemote(workspaceId)) return false;
  try {
    const folder = cloudTargetForValue(cwd), workspace = cloudTargetForValue(workspaceId);
    if (folder && workspace && (folder.workspaceId !== workspace.workspaceId || folder.organizationId !== workspace.organizationId)) return false;
    const target = workspace ?? folder;
    return !target || hasCloudGithubPrCapability(target);
  } catch { return false; }
}
