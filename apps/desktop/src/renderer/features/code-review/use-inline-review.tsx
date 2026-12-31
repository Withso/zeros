import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import type {
  CodeViewItem,
  CodeViewLineSelection,
  SelectedLineRange,
  DiffLineAnnotation,
  LineAnnotation,
} from "@pierre/diffs";
import type { CodeReviewAnchor } from "@zeros/protocol/code-review";
import { anchorFromSelection, snapshotAnchorRevision, type ReviewCodeSnapshot } from "./review-anchors";
import {
  ReviewAnnotationCache,
  reviewSelectionKey,
  type ReviewAnnotationPayload,
  type ReviewSelectionTarget,
} from "./review-annotations";
import { ReviewAnnotationView } from "./review-annotation-view";
import type { CodeReviewController } from "./use-code-review";
import { EMPTY_REVIEW_THREADS } from "./review-thread-model";
import {
  canPostReviewSelection,
  postCapturedReview,
} from "./review-public-post";
import { loadReviewCommentDestination } from "./review-comment-destination";

export function useInlineReview(
  review: CodeReviewController,
  active: boolean,
  itemIds: string | readonly string[],
) {
  const commentsAvailable = review.commentsAvailable !== false;
  const canCreate =
    review.workspaceCommentsAvailable !== false ||
    !!review.external?.postComment ||
    !!review.external?.postMappedComment;
  const threads = commentsAvailable ? review.threads : EMPTY_REVIEW_THREADS;
  const [record, setRecord] = useState<{
    owner: string;
    target: ReviewSelectionTarget | null;
  }>({ owner: review.ownerKey, target: null });
  const [issue, setIssue] = useState<string | null>(null);
  const visibleItems = useMemo(
    () => new Set(typeof itemIds === "string" ? [itemIds] : itemIds),
    [itemIds],
  );
  const selection =
    commentsAvailable &&
    record.owner === review.ownerKey &&
    record.target &&
    visibleItems.has(record.target.itemId)
      ? record.target
      : null;
  // Captured anchors and native payloads have one semantic workspace lifetime.
  const cache = useMemo(
    () => new ReviewAnnotationCache(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the owner deliberately resets this bounded cache
    [review.ownerKey],
  );
  const snapshots = useMemo(
    () => new Map<string, ReviewCodeSnapshot>(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- full source belongs only to the current owner and displayed file set
    [review.ownerKey, visibleItems],
  );
  const native = useRef<{ owner: string; value: CodeViewLineSelection | null }>(
    { owner: review.ownerKey, value: null },
  );
  const latest = useRef({ review, active, selection, snapshots, visibleItems });
  latest.current = { review, active, selection, snapshots, visibleItems };
  // A post pending when this viewer unmounts (another comparison replaced
  // it) must not validate against the comparison it no longer shows.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const select = useCallback(
    (
      itemId: string,
      range: SelectedLineRange | null,
      mode: ReviewSelectionTarget["mode"] = "selection",
    ) => {
      const current = latest.current;
      if (!current.active || current.review.commentsAvailable === false || !current.visibleItems.has(itemId)) return;
      if (!range) {
        native.current = { owner: current.review.ownerKey, value: null };
        setRecord((old) =>
          old.target?.mode === "composer"
            ? old
            : { owner: current.review.ownerKey, target: null },
        );
        return;
      }
      const snapshot = current.snapshots.get(itemId);
      const external = current.review.external;
      const publishable =
        snapshot?.kind === "diff" &&
        (snapshot.confirmedRevision
          ? !!external?.postComment
          : !!external?.postMappedComment);
      if (current.review.workspaceCommentsAvailable === false && !publishable) return;
      const anchor = snapshot && anchorFromSelection(snapshot, range);
      native.current = {
        owner: current.review.ownerKey,
        value: { id: itemId, range },
      };
      if (!anchor) {
        setIssue("Select a valid line range on one side of the code.");
        return;
      }
      setIssue(null);
      const captured: ReviewSelectionTarget = {
        itemId,
        anchor,
        mode,
        ...(snapshot.kind === "diff" && snapshot.confirmedRevision
          ? { confirmedRevision: snapshot.confirmedRevision }
          : external?.mappedTarget
            ? { mappedTarget: external.mappedTarget }
            : {}),
      };
      // A comment the pull request accepts posts there by default, as the
      // person's own GitHub account; Workspace keeps it private.
      const postToPr =
        current.review.workspaceCommentsAvailable === false ||
        (canPostReviewSelection(captured, snapshot, external) &&
          loadReviewCommentDestination() === "pr");
      const target: ReviewSelectionTarget = postToPr
        ? { ...captured, postToPr: true }
        : captured;
      if (mode === "composer")
        current.review.drafts.requestFocus(`new:${reviewSelectionKey(target)}`);
      setRecord((old) => {
        const same =
          old.owner === current.review.ownerKey &&
          old.target &&
          reviewSelectionKey(old.target) === reviewSelectionKey(target);
        // Native selection is reconciled when slots change or a retained surface
        // resumes. Reporting that same range is not a new composer/destination
        // intent, and must preserve text entered while a post was pending.
        if (
          same &&
          (old.target!.mode === mode ||
            (old.target!.mode === "composer" && mode === "selection"))
        )
          return old;
        return { owner: current.review.ownerKey, target };
      });
    },
    [],
  );
  /** Opens the review box at the top of a file for a whole-file comment. */
  const commentOnFile = useCallback((itemId: string) => {
    const current = latest.current;
    if (!current.active || current.review.fileCommentsAvailable !== true || !current.visibleItems.has(itemId)) return;
    const snapshot = current.snapshots.get(itemId);
    const anchor: CodeReviewAnchor = {
      path: itemId, side: "new", startLine: 1, endLine: 1, scope: "file",
      revision: snapshot ? snapshotAnchorRevision(snapshot, "new") : "file",
    };
    const target: ReviewSelectionTarget = { itemId, anchor, mode: "composer" };
    current.review.drafts.requestFocus(`new:${reviewSelectionKey(target)}`);
    setRecord({ owner: current.review.ownerKey, target });
    setIssue(null);
  }, []);
  const setSelection = useCallback((target: ReviewSelectionTarget) => {
    if (latest.current.review.commentsAvailable === false || !latest.current.visibleItems.has(target.itemId)) return;
    setRecord({ owner: latest.current.review.ownerKey, target });
  }, []);
  const cancel = useCallback((target: ReviewSelectionTarget) => {
    setRecord((old) =>
      old.target &&
      reviewSelectionKey(old.target) === reviewSelectionKey(target)
        ? { ...old, target: null }
        : old,
    );
    setIssue(null);
  }, []);
  const annotationsForDiff = useCallback(
    (
      itemId: string,
      snapshot: Extract<ReviewCodeSnapshot, { kind: "diff" }>,
    ) => {
      if (visibleItems.has(itemId)) snapshots.set(itemId, snapshot);
      return cache.forDiff(
        snapshot,
        threads,
        selection?.itemId === itemId ? selection : undefined,
        active,
      );
    },
    [snapshots, visibleItems, cache, threads, selection, active],
  );
  const annotationsForFile = useCallback(
    (
      itemId: string,
      snapshot: Extract<ReviewCodeSnapshot, { kind: "file" }>,
    ) => {
      if (visibleItems.has(itemId)) snapshots.set(itemId, snapshot);
      return cache.forFile(
        snapshot,
        threads,
        selection?.itemId === itemId ? selection : undefined,
        active,
      );
    },
    [snapshots, visibleItems, cache, threads, selection, active],
  );

  const renderAnnotation = useCallback(
    (
      annotation:
        | LineAnnotation<ReviewAnnotationPayload>
        | DiffLineAnnotation<ReviewAnnotationPayload>,
    ) => {
      const target = annotation.metadata.selection;
      const current = latest.current;
      const snapshot = target && current.snapshots.get(target.itemId);
      const adapter = current.review.external;
      const canPost =
        current.review.commentsAvailable !== false &&
        target && canPostReviewSelection(target, snapshot, adapter);
      return (
        <ReviewAnnotationView
          payload={annotation.metadata}
          review={current.review}
          active={current.active}
          onSelect={setSelection}
          onCancel={cancel}
          postComment={
            canPost
              ? async (captured, body) => {
                  const live = latest.current;
                  const now = live.snapshots.get(captured.itemId);
                  await postCapturedReview(
                    captured,
                    now,
                    live.review.external,
                    body,
                    () =>
                      mounted.current
                        ? {
                            snapshot: latest.current.snapshots.get(captured.itemId),
                            external: latest.current.review.external,
                          }
                        : { snapshot: undefined, external: undefined },
                  );
                }
              : undefined
          }
        />
      );
    },
    // Native portals reconcile controls on controller/active transitions even
    // when their immutable annotation payload is unchanged.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- callback identity publishes the current control state to retained native slots
    [review, active, setSelection, cancel],
  );
  // No selection toolbar: releasing a number click or drag opens the
  // composer under the range, as the + does for one line.
  const onLineSelected = useCallback(
    (
      range: SelectedLineRange | null,
      context: { item: CodeViewItem<ReviewAnnotationPayload> },
    ) => {
      select(context.item.id, range, range ? "composer" : "selection");
    },
    [select],
  );
  const onGutterUtilityClick = useCallback(
    (
      range: SelectedLineRange,
      context: { item: CodeViewItem<ReviewAnnotationPayload> },
    ) => {
      select(context.item.id, range, "composer");
    },
    [select],
  );
  const options = useMemo(
    () => ({
      enableLineSelection: active && commentsAvailable && canCreate,
      enableGutterUtility: active && commentsAvailable && canCreate,
      lineHoverHighlight: "both" as const,
      onLineSelected,
      onGutterUtilityClick,
    }),
    [active, commentsAvailable, canCreate, onLineSelected, onGutterUtilityClick],
  );

  const onKeyDown = useCallback(
    (
      event: KeyboardEvent<HTMLElement>,
      defaultItemId: string | null | undefined,
      setNative?: (selection: CodeViewLineSelection | null) => void,
      found?: CodeViewLineSelection | null,
    ) => {
      const current = latest.current;
      if (
        !current.active ||
        current.review.commentsAvailable === false ||
        event.nativeEvent.isComposing ||
        (event.target as HTMLElement).closest(
          "textarea,input,button,[contenteditable=true]",
        )
      )
        return;
      if (event.key === "Escape") {
        const target = current.selection;
        if (
          target &&
          current.review.drafts.getSnapshot(`new:${reviewSelectionKey(target)}`)
            .busy
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        if (target) cancel(target);
        native.current = { owner: current.review.ownerKey, value: null };
        setNative?.(null);
        setIssue(null);
        return;
      }
      if (
        event.key.toLowerCase() === "m" &&
        event.shiftKey &&
        (event.metaKey || event.ctrlKey)
      ) {
        const id = found?.id ?? current.selection?.itemId ?? defaultItemId;
        const snapshot = id && current.snapshots.get(id);
        if (!snapshot || !id) return;
        const hunk =
          snapshot.kind === "diff" ? snapshot.fileDiff.hunks[0] : undefined;
        const previous = found ?? (native.current.owner === current.review.ownerKey ? native.current.value : null);
        const range =
          previous?.id === id
            ? previous.range
            : {
                start: hunk
                  ? hunk.additionCount > 0
                    ? hunk.additionStart
                    : hunk.deletionStart
                  : 1,
                end: hunk
                  ? hunk.additionCount > 0
                    ? hunk.additionStart
                    : hunk.deletionStart
                  : 1,
                ...(hunk
                  ? {
                      side:
                        hunk.additionCount > 0
                          ? ("additions" as const)
                          : ("deletions" as const),
                    }
                  : {}),
              };
        event.preventDefault();
        event.stopPropagation();
        select(id, range, "composer");
        setNative?.({ id, range });
      } else if (
        current.selection?.mode === "selection" &&
        (event.key === "ArrowDown" || event.key === "ArrowUp")
      ) {
        const previous =
          native.current.owner === current.review.ownerKey
            ? native.current.value
            : null;
        if (!previous) return;
        const end = previous.range.end + (event.key === "ArrowDown" ? 1 : -1);
        const range = {
          ...previous.range,
          start: event.shiftKey ? previous.range.start : end,
          end,
        };
        const snapshot = current.snapshots.get(previous.id);
        if (!snapshot || !anchorFromSelection(snapshot, range)) return;
        event.preventDefault();
        select(previous.id, range);
        setNative?.({ id: previous.id, range });
      } else if (
        event.key === "Enter" &&
        current.selection?.mode === "selection"
      ) {
        event.preventDefault();
        current.review.drafts.requestFocus(
          `new:${reviewSelectionKey(current.selection)}`,
        );
        setSelection({ ...current.selection, mode: "composer" });
      }
    },
    [cancel, select, setSelection],
  );
  const snapshotFor = useCallback(
    (itemId: string) => snapshots.get(itemId),
    [snapshots],
  );
  return {
    selection,
    issue,
    select,
    setSelection,
    commentOnFile,
    cancel,
    annotationsForDiff,
    annotationsForFile,
    renderAnnotation,
    options,
    onKeyDown,
    snapshotFor,
  };
}
