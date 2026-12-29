import type { SkippedFile } from "./turn-copies";

export interface TurnResetHost {
  snapshotAvailable(revision: string): Promise<boolean>;
  blobOid(revision: string, path: string): Promise<string | null>;
  canReset?(path: string): Promise<boolean>;
  diskBlobOid(path: string): Promise<string | null>;
  indexBlobOid(path: string): Promise<string | null>;
  restore(path: string, revision: string | null, expectedOid?: string | null): Promise<void>;
  /** A host may publish the file and matching staged entry under one Git lock. */
  restoreStaged?(path: string, revision: string | null, expectedOid: string): Promise<void>;
  restoreIndex(path: string, revision: string): Promise<unknown>;
  removeIndex(path: string): Promise<unknown>;
  readDiskText(path: string): Promise<{ text: string; isBinary: boolean } | null>;
  showText(revision: string, path: string): Promise<{ text: string; isBinary: boolean } | null>;
  mergeText(ours: string, base: string, theirs: string): Promise<{ merged: string; conflict: boolean }>;
  publishMerge(path: string, merged: string, expected: string): Promise<boolean>;
  snapshot(phase: "pre" | "post" | "check", omitted?: SkippedFile[]): Promise<string | null>;
  prune(): Promise<void>;
}

export interface ResetFileOutcome {
  path: string;
  result: "restored" | "deleted" | "merged" | "conflict" | "skipped";
  reason?: string;
}

/** A gitlink, tree or symlink cannot recover a regular file. An empty
 * successful ls-tree is the only proof that a path did not exist. */
export function regularTurnBlob(entry: string): string | null {
  if (!entry) return null;
  const match = /^100(?:644|755) blob ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t/.exec(entry);
  if (!match) throw new Error("Not a regular file in the snapshot");
  return match[1];
}

type SafetyCopy = { revision: string | null; omitted: SkippedFile[] };

async function safetyCopy(host: TurnResetHost, phase: "pre" | "check"): Promise<SafetyCopy> {
  const omitted: SkippedFile[] = [];
  return { revision: await host.snapshot(phase, omitted), omitted };
}

function omittedPath(path: string, omitted: SkippedFile[]) {
  return omitted.some(file => !file.path || file.path === path || path.startsWith(file.path + "/"));
}

/** The authored post-image is the merge base, so later unrelated edits survive. */
async function resetPath(
  host: TurnResetHost,
  path: string,
  targetCommit: string | null,
  baseCommit: string | null,
  safety: SafetyCopy,
  legacy = false,
): Promise<ResetFileOutcome> {
  if (!targetCommit || !await host.snapshotAvailable(targetCommit) || (!legacy && (!baseCommit || !await host.snapshotAvailable(baseCommit)))) {
    return { path, result: "skipped", reason: "no snapshot available" };
  }
  // The live file must be recoverable from this operation's own copy. An
  // exclusion list alone cannot describe ignored paths or nested repositories.
  const missing = { path, result: "skipped" as const, reason: "file not captured" };
  if (!safety.revision || omittedPath(path, safety.omitted) || (host.canReset && !await host.canReset(path))) return missing;
  const captured = await host.blobOid(safety.revision, path);
  const currentOid = await host.diskBlobOid(path);
  if (captured !== currentOid) return missing;
  const targetOid = await host.blobOid(targetCommit, path);
  if (!baseCommit) {
    await host.restore(path, targetOid ? targetCommit : null, currentOid);
    return { path, result: targetOid ? "restored" : "deleted" };
  }
  const baseOid = await host.blobOid(baseCommit, path);

  if (currentOid === baseOid) {
    // Reverting the matching staged blob prevents resurrection on commit; preserve other partial staging.
    const stagedSameBlob =
      currentOid != null && (await host.indexBlobOid(path)) === currentOid;
    if (stagedSameBlob && host.restoreStaged) {
      await host.restoreStaged(path, targetOid ? targetCommit : null, currentOid);
      return { path, result: targetOid ? "restored" : "deleted" };
    }
    if (targetOid) {
      await host.restore(path, targetCommit, currentOid);
      if (stagedSameBlob) await host.restoreIndex(path, targetCommit);
      return { path, result: "restored" };
    }
    if (currentOid) {
      if (stagedSameBlob) {
        await host.removeIndex(path).catch(
          () => {},
        );
      }
      await host.restore(path, null, currentOid);
      return { path, result: "deleted" };
    }
    return { path, result: "skipped", reason: "nothing to do" };
  }

  const cur = await host.readDiskText(path);
  const base = baseOid
    ? await host.showText(baseCommit, path)
    : { text: "", isBinary: false };
  const tgt = targetOid
    ? await host.showText(targetCommit, path)
    : { text: "", isBinary: false };
  if (!cur || cur.isBinary || base?.isBinary || tgt?.isBinary) {
    return {
      path,
      result: "conflict",
      reason: "binary or unreadable; not auto-merged",
    };
  }
  const { merged, conflict } = await host.mergeText(
    cur.text,
    base?.text ?? "",
    tgt?.text ?? "",
  );
  if (conflict) {
    return { path, result: "conflict", reason: "overlapping concurrent edit" };
  }
  if (await host.diskBlobOid(path) !== captured) return missing;
  if (!await host.publishMerge(path, merged, cur.text))
    return { path, result: "conflict", reason: "file changed during merge" };
  return { path, result: "merged" };
}

export interface TurnResetResult {
  applied: ResetFileOutcome[];
  undoPaths?: string[];
  /** Overlapping edits stay untouched. */
  conflicts: ResetFileOutcome[];
  skipped: ResetFileOutcome[];
  preResetSnapshot: string | null;
  /** Undo's merge base distinguishes reset output from edits made afterward. */
  postResetSnapshot: string | null;
}

/** Use the chat post-image as the merge ancestor and retain snapshots for Undo. */
export async function applyTurnReset(
  host: TurnResetHost,
  paths: string[],
  targetCommit: string | null,
  baseCommit: string | null,
): Promise<TurnResetResult> {
  return applyTurnSpanReset(host, [{ paths, preSnapshot: targetCommit, postSnapshot: baseCommit }]);
}

export interface TurnResetStep {
  /** Authored paths for exactly one turn. */
  paths: string[];
  /** Whole-tree state immediately before/after that same turn. */
  preSnapshot: string | null;
  postSnapshot: string | null;
}

/** Unwind oldest-first steps in reverse with each turn's own snapshots; a missing snapshot blocks that path before any write. */
export async function applyTurnSpanReset(
  host: TurnResetHost,
  steps: TurnResetStep[],
): Promise<TurnResetResult> {
  const initial = await safetyCopy(host, "pre");
  const preResetSnapshot = initial.revision;
  await host.prune().catch(() => {});

  const orderedPaths = [...new Set(steps.flatMap((step) => step.paths))];
  if (!preResetSnapshot && orderedPaths.length > 0) {
    return {
      applied: [],
      conflicts: [],
      skipped: orderedPaths.map((path) => ({
        path,
        result: "skipped" as const,
        reason: "could not create pre-reset safety snapshot",
      })),
      preResetSnapshot: null,
      postResetSnapshot: null,
    };
  }
  const outcomes = new Map<string, ResetFileOutcome>();
  const blocked = new Set<string>();
  const touched = new Set<string>();

  for (const step of steps) {
    if (step.preSnapshot && step.postSnapshot && await host.snapshotAvailable(step.preSnapshot) && await host.snapshotAvailable(step.postSnapshot)) continue;
    for (const path of orderedPaths) {
      blocked.add(path);
      outcomes.set(path, {
        path,
        result: "skipped",
        reason: "no snapshot available",
      });
    }
  }

  for (const step of [...steps].reverse()) {
    // A newer inverse may already have changed the same file. Share one
    // fresh tree across such paths without replacing Undo's original copy.
    let intermediate: SafetyCopy | undefined;
    for (const path of new Set(step.paths)) {
      if (blocked.has(path)) continue;
      let outcome: ResetFileOutcome;
      try {
        outcome = await resetPath(
          host,
          path,
          step.preSnapshot,
          step.postSnapshot,
          touched.has(path) ? intermediate ??= await safetyCopy(host, "check") : initial,
        );
      } catch (err) {
        outcome = {
          path,
          result: "skipped",
          reason: err instanceof Error ? err.message : String(err),
        };
      }
      outcomes.set(path, outcome);
      // A failed inverse invalidates earlier merge bases for this path; roll back its newer inverses to avoid a partial reset.
      if (outcome.result === "conflict" || outcome.result === "skipped") {
        if (touched.has(path) && preResetSnapshot) {
          const [rollback] = await undoTurnReset(host, preResetSnapshot, [path]);
          if (rollback?.result === "skipped") {
            outcome = {
              path,
              result: "skipped",
              reason: `reset conflicted and rollback failed: ${rollback.reason ?? "unknown error"}`,
            };
            outcomes.set(path, outcome);
          }
        }
        touched.delete(path);
        blocked.add(path);
      } else {
        touched.add(path);
      }
    }
  }

  const final = orderedPaths.map(
    (path) =>
      outcomes.get(path) ?? {
        path,
        result: "skipped" as const,
        reason: "nothing to do",
      },
  );
  return finishReset(host, final, preResetSnapshot);
}

async function finishReset(host: TurnResetHost, final: ResetFileOutcome[], preResetSnapshot: string | null): Promise<TurnResetResult> {
  const omitted: SkippedFile[] = [];
  const postResetSnapshot = await host.snapshot("post", omitted);
  const applied = final.filter(o => o.result === "restored" || o.result === "merged" || o.result === "deleted");
  return {
    applied,
    undoPaths: postResetSnapshot ? applied.map(o => o.path).filter(path => !omittedPath(path, omitted)) : [],
    conflicts: final.filter((o) => o.result === "conflict"),
    skipped: final.filter((o) => o.result === "skipped"),
    preResetSnapshot,
    postResetSnapshot,
  };
}

/** Use the post-reset snapshot as the merge base; legacy Undo and mid-reset rollback force restore. The caller restores the transcript. */
export async function undoTurnReset(
  host: TurnResetHost,
  snapshot: string,
  paths: string[],
  mergeBase?: string | null,
): Promise<ResetFileOutcome[]> {
  if (!await host.snapshotAvailable(snapshot)) return paths.map(path => ({ path, result: "skipped", reason: "no snapshot available" }));
  if (!paths.length) return [];
  const safety = await safetyCopy(host, "check");
  const out: ResetFileOutcome[] = [];
  for (const path of paths) {
    try {
      out.push(await resetPath(host, path, snapshot, mergeBase ?? null, safety, !mergeBase));
    } catch (err) {
      out.push({
        path,
        result: "skipped",
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}
