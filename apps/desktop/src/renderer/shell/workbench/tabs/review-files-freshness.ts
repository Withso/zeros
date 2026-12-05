/** How long a diff with no known head satisfies a remount on the same refresh generation. */
export const REVIEW_FILES_FRESH_MS = 60_000;

export interface ReviewFilesFreshnessInput {
  retained: { headSha?: string; baseSha?: string } | undefined;
  /** Absent after Retry, which forces a read. */
  meta: { refreshKey: number; at: number } | undefined;
  diffGeneration: number;
  /** A published PR diff, whose head and base SHAs are its comparison identity. */
  publishedDiff: boolean;
  prHeadSha?: string | undefined;
  reviewHeadSha?: string | undefined;
  reviewBaseSha?: string | undefined;
  now: number;
}

/** Whether a remount can render the cached Review files without reading the diff again. */
export function reviewFilesStillFresh(input: ReviewFilesFreshnessInput): boolean {
  const { retained, meta, prHeadSha, reviewHeadSha, reviewBaseSha } = input;
  if (!retained || !meta || meta.refreshKey !== input.diffGeneration) return false;
  if (prHeadSha && retained.headSha !== prHeadSha) return false;
  if (reviewHeadSha && retained.headSha !== reviewHeadSha) return false;
  if (reviewBaseSha && retained.baseSha !== reviewBaseSha) return false;
  if (input.publishedDiff && retained.headSha && (prHeadSha || reviewHeadSha)) return true;
  return input.now - meta.at < REVIEW_FILES_FRESH_MS;
}
