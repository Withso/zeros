import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { runSessionId, type RunAction } from "../../platform/workspace-run-identity";
import { workspaceRunLog } from "../../platform/git";
import { bindPtyWriter } from "./terminal-store";
import { runPreviewCache, type RunPreviewTarget } from "./run-preview-cache";
import { type RunStatusMap } from "./use-run-status";
import { usePreviewAvailable } from "../../platform/cloud-workspace-access";

/** One controller subscription serves main, docked, and sidebar buttons.
 * Inactive workspaces detach streams and reads; returning revalidates logs
 * while the last confirmed address remains immediately available. */
export function useRunPreviewUrls(
  workspaceId: string | null,
  folderKey: string,
  actions: RunAction[],
  statuses: RunStatusMap,
  active: boolean,
) {
  const previewAvailable = usePreviewAvailable(folderKey);
  const identities = JSON.stringify(
    actions
      .filter((action) => statuses[action.id]?.state === "running")
      .map(({ id }) => [id, statuses[id]!.startedAt ?? null, isRemoteDestinationValue(folderKey) ? (statuses[id] as { operationId?: string }).operationId : undefined]),
  );
  const targets = useMemo(
    () =>
      workspaceId && previewAvailable
        ? (JSON.parse(identities) as Array<[string, number | null, string | null]>).map(
            ([actionId, startedAt, run]) => ({
              actionId,
              target: {
                workspaceId,
                folderKey,
                sessionId: runSessionId(folderKey, actionId),
                startedAt,
                ...(run && { run }),
              } satisfies RunPreviewTarget,
            }),
          )
        : [],
    [workspaceId, folderKey, identities, previewAvailable],
  );
  const subscribe = useCallback(
    (listener: () => void) =>
      active && previewAvailable ? runPreviewCache.subscribe(listener) : () => {},
    [active, previewAvailable],
  );
  const version = useSyncExternalStore(
    subscribe,
    runPreviewCache.getVersion,
    runPreviewCache.getVersion,
  );
  useEffect(() => {
    if (!active || !previewAvailable) return;
    const cleanup = targets.map(({ target }) =>
      bindPtyWriter(target.sessionId, (data) =>
        runPreviewCache.append(target, data),
      ),
    );
    for (const { actionId, target } of targets)
      void runPreviewCache.warm(target, () =>
        workspaceRunLog({
          workspaceId: target.workspaceId,
          sessionId: target.sessionId,
          ...(target.run && { actionId, operationId: target.run }),
        }),
      );
    return () => {
      for (const off of cleanup) off();
      for (const { target } of targets) runPreviewCache.invalidate(target);
    };
  }, [active, targets, previewAvailable]);
  return useMemo(
    () =>
      Object.fromEntries(
        targets.map(({ actionId, target }) => [
          actionId,
          runPreviewCache.peek(target),
        ]),
      ),
    // `version` tracks the external values read by cache.peek.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targets, version],
  );
}
