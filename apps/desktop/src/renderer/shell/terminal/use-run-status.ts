// ──────────────────────────────────────────────────────────
// useRunStatuses — live per-action run states for the Run sub-tabs
// ──────────────────────────────────────────────────────────
//
// The Run counterpart of the Setup tab's status poller (useSetupStatus in
// terminal-tab.tsx): fetched from `workspace.runInfo` on mount / workspace
// switch, then re-pulled on every DB_CHANGED{workspaces} broadcast — the
// engine's RunManager fires one for each run transition (running / finished /
// failed / stopped). Statuses key by actionId and merge the engine's live
// in-memory runs over the workspace's durable last-run rows, so a verdict
// survives an app restart (the trunk / `local:` workspace is in-memory only).

import { useEffect, useMemo, useRef, useState } from "react";
import { runSessionId, type RunAction } from "../../platform/workspace-run-identity";

import {
  workspaceRunInfo,
  type Workspace,
  type WorkspaceRunActionStatus,
} from "../../platform/git";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import { isNativeRuntime } from "../../platform/runtime";
import { useGitRefreshKey } from "../use-git-refresh-key";
import { clearRunPending } from "./run-pending-store";
import { observeRunStatuses } from "./run-failure-store";

export type RunStatusMap = Record<string, WorkspaceRunActionStatus>;

export interface RunStatusesSnapshot {
  statuses: RunStatusMap;
  /** Whether `statuses` is an ANSWER rather than a not-read-yet placeholder.
   *  The map reads `{}` in both cases — an action that has never run has no
   *  durable row, so an empty map is a perfectly ordinary "nothing running" —
   *  which makes the two indistinguishable to a caller. Anything that acts on
   *  the NEGATIVE ("no run is live here") must wait for this; a caller that
   *  only reacts to a positive can ignore it. */
  ready: boolean;
  failed: boolean;
}

type RunStatusReadState = {
  key: string;
  refreshKey: number;
  retryVersion: number;
  state: "pending" | "failed" | "success";
};

const EMPTY_RUN_STATUSES: RunStatusMap = {};
const runStatusCache = new Map<string, RunStatusMap>();
const MAX_RUN_STATUS_SNAPSHOTS = 64;
const runInfoRequests = new Map<string, ReturnType<typeof workspaceRunInfo>>();

/** Summary and Terminal share a transport read for each refresh generation.
 * Returning after a hidden run transition must not join an older read that
 * is still in flight. The shared refresh bus tracks those transitions even
 * while these surfaces are closed. */
export function runInfoForRefresh(
  args: Parameters<typeof workspaceRunInfo>[0],
  generation: number,
): ReturnType<typeof workspaceRunInfo> {
  const key = JSON.stringify([
    args.workspaceId,
    args.repoRoot,
    args.sessionIds,
    generation,
  ]);
  const pending = runInfoRequests.get(key);
  if (pending) return pending;
  const promise = workspaceRunInfo(args).finally(() => {
    if (runInfoRequests.get(key) === promise) runInfoRequests.delete(key);
  });
  runInfoRequests.set(key, promise);
  return promise;
}

function cacheRunStatuses(key: string, statuses: RunStatusMap): void {
  runStatusCache.delete(key);
  runStatusCache.set(key, statuses);
  while (runStatusCache.size > MAX_RUN_STATUS_SNAPSHOTS) {
    const oldest = runStatusCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    runStatusCache.delete(oldest);
  }
}

export function useRunStatuses(
  workspace: Workspace | null,
  folderKey: string,
  actions: RunAction[],
  active = true,
): RunStatusesSnapshot {
  const workspaceId = workspace?.id ?? null;
  const repoRoot =
    workspace && isLocalMainWorkspace(workspace)
      ? workspace.repoRoot
      : undefined;
  // Stable key so the effect doesn't refire on every render (actions is a
  // fresh array each resolve).
  const actionIdsKey = useMemo(
    () => actions.map((a) => a.id).join("\n"),
    [actions],
  );
  const cacheKey = JSON.stringify([workspaceId, folderKey, actionIdsKey]);
  const refreshKey = useGitRefreshKey(folderKey, workspaceId, active);
  // Associates each completion with its workspace/actions generation so a
  // context switch can paint the last confirmed badges immediately.
  const [snapshot, setSnapshot] = useState<{
    key: string;
    statuses: RunStatusMap;
  }>(() => ({
    key: cacheKey,
    statuses: runStatusCache.get(cacheKey) ?? EMPTY_RUN_STATUSES,
  }));
  const [retryVersion, setRetryVersion] = useState(0);
  const failedKeysRef = useRef(new Set<string>());
  const [readState, setReadState] = useState<RunStatusReadState>(() => ({
    key: cacheKey,
    refreshKey,
    retryVersion: 0,
    state: runStatusCache.has(cacheKey) ? "success" : "pending",
  }));
  const readFailed =
    readState.key === cacheKey &&
    readState.refreshKey === refreshKey &&
    readState.retryVersion === retryVersion &&
    readState.state === "failed";
  const failed =
    !runStatusCache.has(cacheKey) &&
    (failedKeysRef.current.has(cacheKey) || readFailed);
  useEffect(() => {
    const actionIds = actionIdsKey ? actionIdsKey.split("\n") : [];
    if (!active || !workspaceId || !folderKey || actionIds.length === 0) return;
    let cancelled = false;
    const attempt = { key: cacheKey, refreshKey, retryVersion };
    setReadState({ ...attempt, state: "pending" });
    const sessionIds = actionIds.map((id) => runSessionId(folderKey, id));
    const pull = async () => {
      try {
        const res = await runInfoForRefresh(
          {
            workspaceId,
            repoRoot,
            sessionIds,
          },
          refreshKey,
        );
        // A Stop stays pending until a read shows the run is no longer live,
        // even a superseded read: at worst it re-enables Stop early.
        actionIds.forEach((id, index) => {
          if (res.actions[id]?.state !== "running")
            clearRunPending(sessionIds[index]!, "stopping");
        });
        observeRunStatuses(folderKey, res.actions);
        if (!cancelled) {
          cacheRunStatuses(cacheKey, res.actions);
          failedKeysRef.current.delete(cacheKey);
          setSnapshot({ key: cacheKey, statuses: res.actions });
          setReadState({ ...attempt, state: "success" });
        }
      } catch {
        if (!cancelled) {
          if (!runStatusCache.has(cacheKey)) {
            failedKeysRef.current.delete(cacheKey);
            failedKeysRef.current.add(cacheKey);
            while (failedKeysRef.current.size > MAX_RUN_STATUS_SNAPSHOTS) {
              const oldest = failedKeysRef.current.values().next().value as
                | string
                | undefined;
              if (oldest === undefined) break;
              failedKeysRef.current.delete(oldest);
            }
          }
          setReadState({ ...attempt, state: "failed" });
        }
      }
    };
    void pull();
    return () => {
      cancelled = true;
    };
  }, [
    workspaceId,
    repoRoot,
    folderKey,
    actionIdsKey,
    cacheKey,
    refreshKey,
    retryVersion,
    active,
  ]);
  useEffect(() => {
    if (
      isNativeRuntime() ||
      !active ||
      !workspaceId ||
      !folderKey ||
      !actionIdsKey ||
      !failed ||
      !readFailed
    ) {
      return;
    }
    const retry = () => {
      if (document.visibilityState !== "visible") return;
      setRetryVersion((version) => version + 1);
    };
    window.addEventListener("focus", retry);
    document.addEventListener("visibilitychange", retry);
    return () => {
      window.removeEventListener("focus", retry);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [active, workspaceId, folderKey, actionIdsKey, failed, readFailed]);
  if (!workspaceId || !folderKey) {
    return {
      statuses: EMPTY_RUN_STATUSES,
      ready: false,
      failed: false,
    };
  }
  // A repo that defines NO run actions is an answer, not a pending read — the
  // effect above never pulls, and nothing can be running.
  if (!actionIdsKey) {
    return { statuses: EMPTY_RUN_STATUSES, ready: true, failed: false };
  }
  // The cache is written only by a resolved pull (cacheRunStatuses, called
  // immediately before setSnapshot), so its membership IS the readiness bit —
  // including for a remount that inherits a previous mount's answer. Eviction
  // at the retention bound can flip it back to false, which only ever
  // suppresses a negative until the next pull.
  const ready = runStatusCache.has(cacheKey);
  return {
    statuses:
      snapshot.key === cacheKey
        ? snapshot.statuses
        : (runStatusCache.get(cacheKey) ?? EMPTY_RUN_STATUSES),
    ready,
    failed,
  };
}
