import { cn } from "@/renderer/shared/ui/cn";
import { relTime } from "@/renderer/shell/workbench/tabs/review-model";
import { reviewCommentEdited } from "./review-comment-reference";

/** A muted "edited 2h ago" beside a comment's time; the exact time on hover. */
export function ReviewEditedMark({
  createdAt,
  editedAt,
  className,
}: {
  createdAt: number;
  editedAt: number | null | undefined;
  className?: string;
}) {
  if (!reviewCommentEdited(createdAt, editedAt)) return null;
  return (
    <span
      data-review-comment-edited=""
      className={cn("text-fg3 shrink-0", className)}
      title={`Edited ${new Date(editedAt!).toLocaleString()}`}
    >
      edited {relTime(editedAt!)}
    </span>
  );
}
