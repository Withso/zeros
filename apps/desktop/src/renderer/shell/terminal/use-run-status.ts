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
import {
  getRunStatusResumeRefreshIntent,
  getRunStatusUnrelatedRefreshGeneration,
  useGitRefreshKey,
} from "../use-git-refresh-key";
import { subscribeRunStatusResumeIntent } from "./run-status-resume-intent";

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

type PendingResumeRetry = {
  intentId: string;
  retryVersion: number;
};

type RunStatusResumeState = {
  key: string;
  baseUnrelatedGenerations: Map<string, number>;
  pending: PendingResumeRetry | null;
  latestIntentId: string | null;
};

type RunStatusRequest = {
  key: string;
  generation: number;
  resumeIntentId?: string;
  promise: ReturnType<typeof workspaceRunInfo>;
};

const EMPTY_RUN_STATUSES: RunStatusMap = {};
const runStatusCache = new Map<string, RunStatusMap>();
const MAX_RUN_STATUS_SNAPSHOTS = 64;
const runInfoRequests = new Map<string, ReturnType<typeof workspaceRunInfo>>();
const MAX_RUN_STATUS_RESUME_RESULTS = 64;
type RunInfoResult = Awaited<ReturnType<typeof workspaceRunInfo>>;
type SettledRunInfoResult =
  | { ok: true; value: RunInfoResult }
  | { ok: false; error: unknown };
const runInfoResumeResults = new Map<string, SettledRunInfoResult>();
const runInfoResumeRequests = new Set<string>();

function rememberRunInfoResumeRequest(key: string): void {
  runInfoResumeRequests.delete(key);
  runInfoResumeRequests.add(key);
  while (runInfoResumeRequests.size > MAX_RUN_STATUS_RESUME_RESULTS) {
    const oldest = runInfoResumeRequests.values().next().value as
      | string
      | undefined;
    if (oldest === undefined) break;
    runInfoResumeRequests.delete(oldest);
    runInfoRequests.delete(oldest);
  }
}

function rememberRunInfoResumeResult(
  key: string,
  result: SettledRunInfoResult,
): void {
  runInfoResumeResults.delete(key);
  runInfoResumeResults.set(key, result);
  while (runInfoResumeResults.size > MAX_RUN_STATUS_RESUME_RESULTS) {
    const oldest = runInfoResumeResults.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    runInfoResumeResults.delete(oldest);
  }
}

/** Summary and Terminal share ordinary refresh generations; a native resume
 * intent also shares only its matching capability publication. */
export function runInfoForRefresh(
  args: Parameters<typeof workspaceRunInfo>[0],
  generation: number,
  resumeIntentId?: string,
): ReturnType<typeof workspaceRunInfo> {
  const requestIdentity = [args.workspaceId, args.repoRoot, args.sessionIds];
  const key = JSON.stringify([
    ...requestIdentity,
    resumeIntentId ? ["resume", resumeIntentId] : ["generation", generation],
  ]);
  if (resumeIntentId) {
    const settled = runInfoResumeResults.get(key);
    if (settled) {
      runInfoResumeResults.delete(key);
      runInfoResumeResults.set(key, settled);
      return settled.ok
        ? Promise.resolve(settled.value)
        : Promise.reject(settled.error);
    }
  }
  const pending = runInfoRequests.get(key);
  if (pending) return pending;
  if (resumeIntentId) {
    const promise = workspaceRunInfo(args);
    runInfoRequests.set(key, promise);
    rememberRunInfoResumeRequest(key);
    void promise.then(
      (value) => rememberRunInfoResumeResult(key, { ok: true, value }),
      (error: unknown) => rememberRunInfoResumeResult(key, { ok: false, error }),
    ).finally(() => {
      if (runInfoRequests.get(key) === promise) {
        runInfoResumeRequests.delete(key);
        runInfoRequests.delete(key);
      }
    });
    return promise;
  }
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
  const retryVersionRef = useRef(0);
  const requestRef = useRef<RunStatusRequest | null>(null);
  const resumeStateRef = useRef<RunStatusResumeState>({
    key: cacheKey,
    baseUnrelatedGenerations: new Map(),
    pending: null,
    latestIntentId: null,
  });
  if (resumeStateRef.current.key !== cacheKey) {
    resumeStateRef.current = {
      key: cacheKey,
      baseUnrelatedGenerations: new Map(),
      pending: null,
      latestIntentId: null,
    };
    requestRef.current = null;
  }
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
    const resumeState = resumeStateRef.current;
    const pendingResume = resumeState.pending;
    let resumeIntentId: string | undefined;
    let readGeneration = refreshKey;
    let reusePreviousRequest = false;
    if (pendingResume?.retryVersion === retryVersion) {
      resumeIntentId = pendingResume.intentId;
      resumeState.pending = null;
    }
    const taggedResume = getRunStatusResumeRefreshIntent(
      folderKey,
      refreshKey,
    );
    if (!resumeIntentId && taggedResume) {
      if (
        resumeState.latestIntentId &&
        taggedResume.intentId !== resumeState.latestIntentId
      ) {
        const previousRequest = requestRef.current;
        if (
          previousRequest?.key === cacheKey &&
          previousRequest.resumeIntentId === resumeState.latestIntentId
        ) {
          readGeneration = previousRequest.generation;
          resumeIntentId = previousRequest.resumeIntentId;
          reusePreviousRequest = true;
        } else {
          return;
        }
      } else {
        const baseGeneration = resumeState.baseUnrelatedGenerations.get(
          taggedResume.intentId,
        );
        if (
          baseGeneration !== undefined &&
          taggedResume.previousUnrelatedGeneration <= baseGeneration
        ) {
          resumeIntentId = taggedResume.intentId;
        } else if (
          baseGeneration !== undefined &&
          taggedResume.previousUnrelatedGeneration > baseGeneration
        ) {
          readGeneration = taggedResume.previousUnrelatedGeneration;
          reusePreviousRequest = true;
        }
      }
    }
    const attempt = { key: cacheKey, refreshKey, retryVersion };
    setReadState({ ...attempt, state: "pending" });
    const sessionIds = actionIds.map((id) => runSessionId(folderKey, id));
    const pull = async () => {
      try {
        const previousRequest = requestRef.current;
        const requestArgs = { workspaceId, repoRoot, sessionIds };
        const request =
          reusePreviousRequest &&
          previousRequest?.key === cacheKey &&
          previousRequest.generation === readGeneration
            ? previousRequest.promise
            : runInfoForRefresh(requestArgs, readGeneration, resumeIntentId);
        requestRef.current = {
          key: cacheKey,
          generation: readGeneration,
          resumeIntentId,
          promise: request,
        };
        const res = await request;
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
      !active ||
      !workspaceId ||
      !folderKey ||
      !actionIdsKey ||
      !failed
    ) {
      return;
    }
    const retry = (intentId?: string) => {
      if (document.visibilityState !== "visible") return;
      const nextRetryVersion = retryVersionRef.current + 1;
      retryVersionRef.current = nextRetryVersion;
      if (intentId) {
        const resumeState = resumeStateRef.current;
        resumeState.latestIntentId = intentId;
        const baseUnrelatedGeneration = getRunStatusUnrelatedRefreshGeneration(
          folderKey,
          workspaceId,
        );
        resumeState.baseUnrelatedGenerations.delete(intentId);
        resumeState.baseUnrelatedGenerations.set(
          intentId,
          baseUnrelatedGeneration,
        );
        while (resumeState.baseUnrelatedGenerations.size > MAX_RUN_STATUS_RESUME_RESULTS) {
          const oldest = resumeState.baseUnrelatedGenerations.keys().next()
            .value as string | undefined;
          if (oldest === undefined) break;
          resumeState.baseUnrelatedGenerations.delete(oldest);
        }
        resumeState.pending = {
          intentId,
          retryVersion: nextRetryVersion,
        };
      }
      setRetryVersion(nextRetryVersion);
    };
    if (isNativeRuntime()) {
      return subscribeRunStatusResumeIntent(folderKey, retry);
    }
    if (!readFailed) return;
    const retryFromWindow = () => retry();
    window.addEventListener("focus", retryFromWindow);
    document.addEventListener("visibilitychange", retryFromWindow);
    return () => {
      window.removeEventListener("focus", retryFromWindow);
      document.removeEventListener("visibilitychange", retryFromWindow);
    };
  }, [
    active,
    workspaceId,
    folderKey,
    actionIdsKey,
    failed,
    readFailed,
    refreshKey,
  ]);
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
