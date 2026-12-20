import { useCallback, useMemo, useRef, useState } from "react";

import { useCloudGithubPrScope } from "../../../platform/cloud-github-pr-scope";
import type { PrCheckLog } from "../../../platform/git";
import type { ReviewProvider, ReviewTarget } from "../../pr/review-provider";

export type CheckRunReadState<T> =
  | { status: "loading" }
  | { status: "loaded"; value: T }
  | { status: "error" };

export interface CheckRunReader<T> {
  get(checkRunId: number): CheckRunReadState<T> | undefined;
  /** Reads a check run's value unless it is loading or loaded; a failed read is tried again. */
  load(checkRunId: number): void;
}

export type CheckAnnotationsState = CheckRunReadState<string | null>;
export type CheckAnnotationsReader = CheckRunReader<string | null>;
export type CheckLogState = CheckRunReadState<PrCheckLog>;
export type CheckLogReader = CheckRunReader<PrCheckLog>;

/** One PR view's reads of one value per check run, started only when someone opens a check and kept while the view
 * lives, by PR, connection and check run (a run's ID is never reused, so a new head or re-run is a new key), at most
 * `maxEntries` of them. Undefined when the provider cannot read the value. */
function useCheckRunReader<T>(args: {
  provider: ReviewProvider;
  workspaceId: string;
  prNumber: number;
  read: ((target: ReviewTarget, checkRunId: number) => Promise<T>) | undefined;
  maxEntries: number;
}): CheckRunReader<T> | undefined {
  const { provider, workspaceId, prNumber, read, maxEntries } = args;
  const cloudScope = useCloudGithubPrScope(workspaceId);
  const scope = JSON.stringify([provider.cacheKey, workspaceId, prNumber, cloudScope]);
  const [entries, setEntries] = useState<ReadonlyMap<string, CheckRunReadState<T>>>(() => new Map());
  // Reads in flight, so a second open before the next render starts none.
  const inflight = useRef(new Set<string>());
  const available = !!read;

  const load = useCallback(
    (checkRunId: number) => {
      if (!read) return;
      const key = JSON.stringify([scope, checkRunId]);
      const status = entries.get(key)?.status;
      if (inflight.current.has(key) || status === "loading" || status === "loaded") return;
      const settle = (next: CheckRunReadState<T>) =>
        setEntries((prev) => {
          const updated = new Map(prev);
          updated.delete(key);
          updated.set(key, next);
          while (updated.size > maxEntries) updated.delete(updated.keys().next().value!);
          return updated;
        });
      inflight.current.add(key);
      settle({ status: "loading" });
      read({ workspaceId, hostOrigin: provider.hostOrigin, reviewRef: String(prNumber) }, checkRunId)
        .then(
          (value) => settle({ status: "loaded", value }),
          () => settle({ status: "error" }),
        )
        .finally(() => inflight.current.delete(key));
    },
    [provider, read, scope, entries, workspaceId, prNumber, maxEntries],
  );

  return useMemo(
    () => (available ? { get: (checkRunId: number) => entries.get(JSON.stringify([scope, checkRunId])), load } : undefined),
    [available, entries, scope, load],
  );
}

/** A PR view's failed check annotations, as one plain-text reason per check run. */
export function useReviewCheckAnnotations(args: {
  provider: ReviewProvider;
  workspaceId: string;
  prNumber: number;
}): CheckAnnotationsReader | undefined {
  const { provider } = args;
  const read = useMemo(
    () => provider.getCheckAnnotations
      ? (target: ReviewTarget, checkRunId: number) =>
          provider.getCheckAnnotations!(target, checkRunId).then((result) => result.reason)
      : undefined,
    [provider],
  );
  return useCheckRunReader({ ...args, read, maxEntries: 64 });
}

/** A PR view's GitHub Actions job logs. Each holds up to a few hundred KB, so only the last few opened are kept. */
export function useReviewCheckLogs(args: {
  provider: ReviewProvider;
  workspaceId: string;
  prNumber: number;
}): CheckLogReader | undefined {
  const { provider } = args;
  const read = useMemo(
    () => provider.getCheckLog
      ? (target: ReviewTarget, checkRunId: number) => provider.getCheckLog!(target, checkRunId)
      : undefined,
    [provider],
  );
  return useCheckRunReader({ ...args, read, maxEntries: 8 });
}
