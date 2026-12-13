import { useCallback, useMemo, useRef, useState } from "react";

import { useCloudGithubPrScope } from "../../../platform/cloud-github-pr-scope";
import type { ReviewProvider } from "../../pr/review-provider";

export type CheckAnnotationsState =
  | { status: "loading" }
  | { status: "loaded"; reason: string | null }
  | { status: "error" };

export interface CheckAnnotationsReader {
  get(checkRunId: number): CheckAnnotationsState | undefined;
  /** Reads a check run's annotations unless they are loading or loaded; a failed read is tried again. */
  load(checkRunId: number): void;
}

const MAX_ENTRIES = 64;

/** A PR view's failed check annotations, read only when someone opens a check and kept while the view lives, by PR,
 * connection and check run (a run's ID is never reused, so a new head or re-run is a new key). Undefined when the
 * provider cannot read them. */
export function useReviewCheckAnnotations(args: {
  provider: ReviewProvider;
  workspaceId: string;
  prNumber: number;
}): CheckAnnotationsReader | undefined {
  const { provider, workspaceId, prNumber } = args;
  const cloudScope = useCloudGithubPrScope(workspaceId);
  const scope = JSON.stringify([provider.cacheKey, workspaceId, prNumber, cloudScope]);
  const [entries, setEntries] = useState<ReadonlyMap<string, CheckAnnotationsState>>(() => new Map());
  // Reads in flight, so a second open before the next render starts none.
  const inflight = useRef(new Set<string>());
  const available = !!provider.getCheckAnnotations;

  const load = useCallback(
    (checkRunId: number) => {
      if (!provider.getCheckAnnotations) return;
      const key = JSON.stringify([scope, checkRunId]);
      const status = entries.get(key)?.status;
      if (inflight.current.has(key) || status === "loading" || status === "loaded") return;
      const settle = (next: CheckAnnotationsState) =>
        setEntries((prev) => {
          const updated = new Map(prev);
          updated.delete(key);
          updated.set(key, next);
          while (updated.size > MAX_ENTRIES) updated.delete(updated.keys().next().value!);
          return updated;
        });
      inflight.current.add(key);
      settle({ status: "loading" });
      provider.getCheckAnnotations({ workspaceId, hostOrigin: provider.hostOrigin, reviewRef: String(prNumber) }, checkRunId)
        .then(
          (result) => settle({ status: "loaded", reason: result.reason }),
          () => settle({ status: "error" }),
        )
        .finally(() => inflight.current.delete(key));
    },
    [provider, scope, entries, workspaceId, prNumber],
  );

  return useMemo(
    () => (available ? { get: (checkRunId: number) => entries.get(JSON.stringify([scope, checkRunId])), load } : undefined),
    [available, entries, scope, load],
  );
}
