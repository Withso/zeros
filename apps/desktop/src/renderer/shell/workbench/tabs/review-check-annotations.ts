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
const EMPTY: ReadonlyMap<string, CheckAnnotationsState> = new Map();
const entryKey = (checkRunId: number, headSha: string | null) => `${checkRunId}:${headSha ?? ""}`;

/** A PR view's failed check annotations, read only when someone opens a check and kept, by check run and head
 * commit, while the view lives. Undefined when the provider cannot read them. */
export function useReviewCheckAnnotations(args: {
  provider: ReviewProvider;
  workspaceId: string;
  prNumber: number;
  headSha: string | null;
}): CheckAnnotationsReader | undefined {
  const { provider, workspaceId, prNumber, headSha } = args;
  const cloudScope = useCloudGithubPrScope(workspaceId);
  const scope = JSON.stringify([provider.cacheKey, workspaceId, prNumber, cloudScope]);
  const [cache, setCache] = useState<{ scope: string; entries: ReadonlyMap<string, CheckAnnotationsState> }>(
    () => ({ scope, entries: EMPTY }),
  );
  const entries = cache.scope === scope ? cache.entries : EMPTY;
  // Settled and in-flight reads by scope, check run and head; read and written only from load.
  const started = useRef(new Map<string, "loading" | "loaded" | "error">());
  const available = !!provider.getCheckAnnotations;

  const load = useCallback(
    (checkRunId: number) => {
      if (!provider.getCheckAnnotations) return;
      const key = entryKey(checkRunId, headSha), startedKey = JSON.stringify([scope, key]);
      const state = started.current.get(startedKey);
      if (state === "loading" || state === "loaded") return;
      // A read that settles after the view moved to another PR or connection leaves that one's entries alone.
      const settle = (next: CheckAnnotationsState) =>
        setCache((prev) => {
          if (prev.scope !== scope && next.status !== "loading") return prev;
          const updated = new Map(prev.scope === scope ? prev.entries : EMPTY);
          updated.delete(key);
          updated.set(key, next);
          while (updated.size > MAX_ENTRIES) updated.delete(updated.keys().next().value!);
          return { scope, entries: updated };
        });
      started.current.delete(startedKey);
      started.current.set(startedKey, "loading");
      while (started.current.size > MAX_ENTRIES) started.current.delete(started.current.keys().next().value!);
      settle({ status: "loading" });
      provider.getCheckAnnotations({ workspaceId, hostOrigin: provider.hostOrigin, reviewRef: String(prNumber) }, checkRunId).then(
        (result) => {
          started.current.set(startedKey, "loaded");
          settle({ status: "loaded", reason: result.reason });
        },
        () => {
          started.current.set(startedKey, "error");
          settle({ status: "error" });
        },
      );
    },
    [provider, scope, headSha, workspaceId, prNumber],
  );

  return useMemo(
    () => (available ? { get: (checkRunId: number) => entries.get(entryKey(checkRunId, headSha)), load } : undefined),
    [available, entries, headSha, load],
  );
}
