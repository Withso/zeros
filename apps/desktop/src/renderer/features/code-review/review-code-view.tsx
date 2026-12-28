import { useCallback, useMemo, useRef, useState } from "react";
import { CodeView, PatchDiff, type CodeViewHandle } from "@pierre/diffs/react";
import {
  getSingularPatch,
  type CodeViewItem,
  type SelectedLineRange,
  type FileContents,
} from "@pierre/diffs";
import {
  finishDiffRender,
  zerosCodeViewOptions,
  zerosDiffOptions,
} from "@/renderer/shared/theme/diff-theme";
import { useCodeFontRevision } from "@/renderer/shared/theme/code-font";
import { useCodeTheme } from "@/renderer/shared/theme/use-code-theme";
import {
  reviewContentRevision,
  type ReviewCodeSnapshot,
} from "./review-anchors";
import {
  reviewAnnotationVersion,
  type ReviewAnnotationPayload,
} from "./review-annotations";
import {
  retainReviewCodeViewItem,
  reviewCodeViewVersion,
} from "./review-code-view-items";
import { ReviewFeedback } from "./review-feedback";
import { syncConflictRowsStyle } from "./merge-conflict-pierre";
import { labelReviewGutter, REVIEW_GUTTER_CSS } from "./review-pierre-options";
import { useDiffSelection } from "./use-diff-selection";
import { useInlineReview } from "./use-inline-review";
import type { CodeReviewController } from "./use-code-review";

function diffSnapshot(
  path: string,
  patch: string,
  confirmedRevision?: string,
): Extract<ReviewCodeSnapshot, { kind: "diff" }> | null {
  try {
    return {
      kind: "diff",
      path,
      revision: reviewContentRevision(patch),
      fileDiff: getSingularPatch(patch),
      confirmedRevision,
    };
  } catch {
    return null;
  }
}

export function ReviewDiffView({
  path,
  patch,
  review,
  active,
  diffStyle,
  confirmedRevision,
  onScroller,
}: {
  path: string;
  patch: string;
  review: CodeReviewController;
  active: boolean;
  diffStyle: "unified" | "split";
  confirmedRevision?: string;
  onScroller?: (element: HTMLDivElement | null) => void;
}) {
  const snapshot = useMemo(
    () => diffSnapshot(path, patch, confirmedRevision),
    [path, patch, confirmedRevision],
  );
  if (!snapshot)
    return <p className="text-fg3 p-4 text-xs">No textual diff to show.</p>;
  return (
    <ReviewedCodeView
      snapshot={snapshot}
      review={review}
      active={active}
      diffStyle={diffStyle}
      onScroller={onScroller}
    />
  );
}

export function ReviewSourceView({
  path,
  content,
  review,
  active,
  onScroller,
  conflictRows,
}: {
  path: string;
  content: string;
  review: CodeReviewController;
  active: boolean;
  onScroller?: (element: HTMLDivElement | null) => void;
  /** A read-only Git conflict: its blocks marked in place, without actions. */
  conflictRows?: string | null;
}) {
  const snapshot = useMemo<Extract<ReviewCodeSnapshot, { kind: "file" }>>(
    () => ({
      kind: "file",
      path,
      content,
      revision: reviewContentRevision(content),
    }),
    [path, content],
  );
  return (
    <ReviewedCodeView
      snapshot={snapshot}
      review={review}
      active={active}
      diffStyle="unified"
      onScroller={onScroller}
      conflictRows={conflictRows}
    />
  );
}

function ReviewedCodeView({
  snapshot,
  review,
  active,
  diffStyle,
  onScroller,
  conflictRows,
}: {
  snapshot: ReviewCodeSnapshot;
  review: CodeReviewController;
  active: boolean;
  diffStyle: "unified" | "split";
  onScroller?: (element: HTMLDivElement | null) => void;
  conflictRows?: string | null;
}) {
  const view = useRef<CodeViewHandle<ReviewAnnotationPayload, undefined>>(null);
  const inline = useInlineReview(review, active, snapshot.path);
  const { annotationsForDiff, annotationsForFile } = inline;
  const theme = useCodeTheme();
  const fontRevision = useCodeFontRevision();
  const retained = useMemo(
    () => new Map<string, CodeViewItem<ReviewAnnotationPayload>>(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- this single-file viewer retains prepared objects only for its current owner and path
    [review.ownerKey, snapshot.path],
  );
  const file = useMemo<FileContents | undefined>(
    () =>
      snapshot.kind === "file"
        ? {
            name: snapshot.path,
            contents: snapshot.content,
            cacheKey: snapshot.revision,
          }
        : undefined,
    [snapshot],
  );
  const items = useMemo<CodeViewItem<ReviewAnnotationPayload>[]>(() => {
    if (snapshot.kind === "diff") {
      const annotations = annotationsForDiff(snapshot.path, snapshot);
      return [
        retainReviewCodeViewItem(retained, {
          id: snapshot.path,
          type: "diff",
          fileDiff: snapshot.fileDiff,
          annotations,
          version: reviewCodeViewVersion(
            `${snapshot.revision}:${reviewAnnotationVersion(annotations)}`,
            active,
          ),
        }),
      ];
    }
    const annotations = annotationsForFile(snapshot.path, snapshot);
    return [
      retainReviewCodeViewItem(retained, {
        id: snapshot.path,
        type: "file",
        file: file!,
        annotations,
        version: reviewCodeViewVersion(
          `${snapshot.revision}:${reviewAnnotationVersion(annotations)}`,
          active,
        ),
      }),
    ];
  }, [
    snapshot,
    file,
    annotationsForDiff,
    annotationsForFile,
    retained,
    active,
  ]);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const container = useCallback(
    (element: HTMLDivElement | null) => {
      setScroller(element);
      onScroller?.(element);
    },
    [onScroller],
  );
  const selectionRedrawn = useDiffSelection({ active, view, scroller, items, layout: diffStyle });
  const options = useMemo(() => {
    const shared = zerosCodeViewOptions<ReviewAnnotationPayload>({
      diffStyle,
      codeThemeId: theme,
      fontRevision,
      disableFileHeader: true,
      surface: snapshot.kind === "file" ? "bg1" : "bg1-raised",
    });
    return {
      ...shared,
      ...inline.options,
      unsafeCSS: `${shared.unsafeCSS ?? ""}\n${REVIEW_GUTTER_CSS}`,
      onPostRender: (node: HTMLElement) => {
        finishDiffRender(node);
        labelReviewGutter(node);
        syncConflictRowsStyle(node, conflictRows);
        selectionRedrawn();
      },
    };
  }, [diffStyle, theme, fontRevision, snapshot.kind, inline.options, conflictRows, selectionRedrawn]);
  return (
    <div
      data-reviewed-code-view
      className="relative h-full min-h-0 focus-visible:outline-none"
      tabIndex={active ? 0 : -1}
      aria-label="Code review. Press Command or Control Shift M to comment on lines."
      onKeyDown={(event) =>
        inline.onKeyDown(event, snapshot.path, (selection) =>
          view.current?.setSelectedLines(selection),
        )
      }
    >
      <CodeView
        ref={view}
        items={items}
        options={options}
        containerRef={container}
        renderAnnotation={inline.renderAnnotation}
        renderCodeViewFooter={() => (
          <>
            {inline.issue && (
              <p role="status" className="text-fg3 px-3 py-2 font-sans text-xs">
                {inline.issue}
              </p>
            )}
            <ReviewFeedback review={review} />
          </>
        )}
        className="relative h-full min-h-0 overflow-x-hidden overflow-y-auto"
      />
    </div>
  );
}

/** Review's existing stacked cards retain their content-visibility boundary;
 * the native single-file renderer adds no second scroll surface/virtualizer. */
export function ReviewPatchDiff({
  path,
  patch,
  review,
  active,
  diffStyle = "unified",
  confirmedRevision,
  onRedraw,
}: {
  path: string;
  patch: string;
  review: CodeReviewController;
  active: boolean;
  diffStyle?: "unified" | "split";
  confirmedRevision?: string;
  onRedraw?: () => void;
}) {
  const snapshot = useMemo(
    () => diffSnapshot(path, patch, confirmedRevision),
    [path, patch, confirmedRevision],
  );
  if (!snapshot)
    return <p className="text-fg3 p-4 text-xs">No textual diff to show.</p>;
  return (
    <ReviewedPatch
      snapshot={snapshot}
      patch={patch}
      review={review}
      active={active}
      diffStyle={diffStyle}
      onRedraw={onRedraw}
    />
  );
}

function ReviewedPatch({
  snapshot,
  patch,
  review,
  active,
  diffStyle,
  onRedraw,
}: {
  snapshot: Extract<ReviewCodeSnapshot, { kind: "diff" }>;
  patch: string;
  review: CodeReviewController;
  active: boolean;
  diffStyle: "unified" | "split";
  onRedraw?: () => void;
}) {
  const inline = useInlineReview(review, active, snapshot.path);
  const { select } = inline;
  const theme = useCodeTheme();
  const annotations = inline.annotationsForDiff(snapshot.path, snapshot);
  const options = useMemo(() => {
    const shared = zerosDiffOptions({
      codeThemeId: theme,
      disableFileHeader: true,
      diffStyle,
    });
    return {
      ...shared,
      enableLineSelection: active,
      enableGutterUtility: active,
      lineHoverHighlight: "both" as const,
      // No selection toolbar: releasing a number click or drag opens the
      // composer under the range.
      onLineSelected: (range: SelectedLineRange | null) =>
        select(snapshot.path, range, range ? "composer" : "selection"),
      onGutterUtilityClick: (range: SelectedLineRange) =>
        select(snapshot.path, range, "composer"),
      unsafeCSS: `${shared.unsafeCSS}\n${REVIEW_GUTTER_CSS}`,
      onPostRender: (node: HTMLElement) => {
        finishDiffRender(node);
        labelReviewGutter(node);
        onRedraw?.();
      },
    };
  }, [active, diffStyle, theme, select, snapshot.path, onRedraw]);
  return (
    <div
      tabIndex={active ? 0 : -1}
      className="focus-visible:outline-none"
      aria-label={`Review ${snapshot.path}`}
      onKeyDown={(event) => inline.onKeyDown(event, snapshot.path)}
    >
      <PatchDiff
        patch={patch}
        options={options}
        lineAnnotations={annotations}
        renderAnnotation={inline.renderAnnotation}
      />
      {inline.issue && (
        <p role="status" className="text-fg3 px-3 py-2 text-xs">
          {inline.issue}
        </p>
      )}
    </div>
  );
}
