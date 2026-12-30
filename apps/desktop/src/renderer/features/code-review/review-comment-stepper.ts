import { reviewThreadPlacement, type ReviewCodeSnapshot } from "./review-anchors";
import { reviewThreadKey, type CodeReviewThreadItem } from "./review-thread-model";

/** One open discussion the Changes stream draws, in reading order. */
export interface ReviewStepTarget {
  key: string;
  path: string;
  fileIndex: number;
  side: "old" | "new";
  /** Where it is drawn now; 0 is the file's own slot above its code. */
  line: number;
}

/** What is laid out on screen, in viewport coordinates. Pierre renders only
 *  a window of each file, so anything not measured is placed by its file and
 *  line against the files and lines that are. */
export interface ReviewStepObservation {
  viewport: { top: number; bottom: number };
  threads: ReadonlyMap<string, { top: number; bottom: number }>;
  /** Files with a drawn header, by index in the stream. */
  files: ReadonlyMap<number, ReviewStepFile>;
}

export interface ReviewStepFile {
  headerTop: number;
  /** The numbered rows on screen, by side. */
  lines: Partial<Record<"old" | "new", { min: number; max: number }>>;
}

export interface ReviewStepSplit {
  above: readonly ReviewStepTarget[];
  below: readonly ReviewStepTarget[];
}

/** Open discussions the stream draws: a discussion that lost its code
 *  shows in its file's slot only when it is private to the workspace. */
export function reviewStepTargets(
  threads: readonly CodeReviewThreadItem[],
  files: readonly { path: string; oldPath?: string }[],
  snapshotFor: (path: string) => ReviewCodeSnapshot | undefined,
): ReviewStepTarget[] {
  const index = new Map<string, number>();
  files.forEach((file, at) => index.set(file.path, at));
  const oldIndex = new Map<string, number>();
  files.forEach((file, at) => {
    if (file.oldPath && file.oldPath !== file.path) oldIndex.set(file.oldPath, at);
  });
  const targets: ReviewStepTarget[] = [];
  for (const thread of threads) {
    if (thread.resolved || thread.deleted) continue;
    const anchor = thread.anchor;
    const fileIndex =
      index.get(anchor.path) ?? (anchor.side === "old" ? oldIndex.get(anchor.path) : undefined);
    if (fileIndex === undefined) continue;
    const path = files[fileIndex]!.path;
    const snapshot = snapshotFor(path);
    const line = snapshot
      ? reviewThreadPlacement(thread, snapshot).lineNumber
      : thread.anchorMissing || anchor.scope === "file" ? 0 : anchor.endLine;
    if (line === 0 && thread.source !== "workspace") continue;
    targets.push({
      key: reviewThreadKey(thread),
      path,
      fileIndex,
      side: anchor.side === "old" ? "old" : "new",
      line,
    });
  }
  return targets.sort(
    (a, b) => a.fileIndex - b.fileIndex || a.line - b.line || a.key.localeCompare(b.key),
  );
}

/** Discussions wholly above and wholly below the viewport, each in reading
 *  order. Hidden discussions on visible lines are the first Next targets. */
export function splitReviewStepTargets(
  targets: readonly ReviewStepTarget[],
  observed: ReviewStepObservation,
  hideComments = false,
): ReviewStepSplit {
  const { viewport } = observed;
  let first: number | undefined;
  let last: number | undefined;
  for (const [fileIndex, file] of observed.files) {
    // A sticky header pins to the top while its file scrolls under it.
    if (file.headerTop <= viewport.top + 1 && (first === undefined || fileIndex > first)) first = fileIndex;
    if (file.headerTop < viewport.bottom && (last === undefined || fileIndex > last)) last = fileIndex;
  }
  if (first === undefined && observed.files.size)
    first = Math.min(...observed.files.keys());
  const above: ReviewStepTarget[] = [];
  const below: ReviewStepTarget[] = [];
  for (const target of targets) {
    const place = position(target, observed, first, last);
    if (place === "above") above.push(target);
    else if (place === "below" || hideComments) below.push(target);
  }
  return { above, below };
}

function position(
  target: ReviewStepTarget,
  observed: ReviewStepObservation,
  first: number | undefined,
  last: number | undefined,
): "above" | "visible" | "below" {
  const { viewport } = observed;
  const measured = observed.threads.get(target.key);
  if (measured) {
    if (measured.bottom <= viewport.top + 1) return "above";
    if (measured.top >= viewport.bottom - 1) return "below";
    return "visible";
  }
  if (first !== undefined && target.fileIndex < first) return "above";
  if (last !== undefined && target.fileIndex > last) return "below";
  const file = observed.files.get(target.fileIndex);
  if (!file) return first === undefined ? "below" : "above";
  if (target.line === 0) return file.headerTop <= viewport.top + 1 ? "above" : "visible";
  const lines = file.lines[target.side] ?? file.lines.new ?? file.lines.old;
  // A file on screen with no visible code (collapsed, or its header at the
  // bottom edge) holds its discussions below.
  if (!lines) return file.headerTop <= viewport.top + 1 ? "above" : "below";
  if (target.line < lines.min) return "above";
  if (target.line > lines.max) return "below";
  return "visible";
}
