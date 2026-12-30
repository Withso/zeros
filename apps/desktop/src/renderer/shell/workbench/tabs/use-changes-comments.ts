import { useLayoutEffect, useMemo, useReducer } from "react";
import { reviewThreadKey } from "@/renderer/features/code-review/review-thread-model";
import type { CodeReviewController } from "@/renderer/features/code-review/use-code-review";
import { setHideComments, useHideComments } from "./changes-view-preferences";

export function useChangesComments(
  { drafts, threads, commentsAvailable }: Pick<CodeReviewController, "drafts" | "threads" | "commentsAvailable">,
  active: boolean,
) {
  const hideComments = useHideComments() && commentsAvailable !== false;
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    if (!active || !hideComments) return;
    return drafts.onFinish((key, submitted) => {
      if (submitted && !key.startsWith("edit:")) setHideComments(false);
      else refresh();
    });
  }, [active, hideComments, drafts]);

  const visible = useMemo(() => {
    if (!hideComments) return threads;
    return threads.filter((thread) => {
      const key = reviewThreadKey(thread);
      return drafts.isOpen(`reply:${key}`) ||
        thread.comments.some((comment) => drafts.isOpen(`edit:${key}:${comment.id}`));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh on draft completion, not each keystroke
  }, [threads, hideComments, drafts, revision, active]);
  return { hideComments, threads: visible };
}
