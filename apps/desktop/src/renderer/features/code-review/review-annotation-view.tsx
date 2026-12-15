import {
  Tabs,
  TabsList,
  TabsTrigger,
} from "@/renderer/shared/ui/primitives";
import { InlineReviewThread } from "./inline-review-thread";
import { ReviewComposer } from "./review-composer";
import { ReviewSelectionToolbar } from "./review-selection-toolbar";
import {
  reviewSelectionKey,
  type ReviewAnnotationPayload,
  type ReviewSelectionTarget,
} from "./review-annotations";
import type { CodeReviewController } from "./use-code-review";
import { reviewRangeLabel, reviewThreadKey } from "./review-thread-model";
import { saveReviewCommentDestination } from "./review-comment-destination";

export function ReviewAnnotationView({
  payload,
  review,
  active,
  onSelect,
  onCancel,
  postComment,
}: {
  payload: ReviewAnnotationPayload;
  review: CodeReviewController;
  active: boolean;
  onSelect: (target: ReviewSelectionTarget) => void;
  onCancel: (target: ReviewSelectionTarget) => void;
  postComment?: (target: ReviewSelectionTarget, body: string) => Promise<void>;
}) {
  const commentsAvailable = review.commentsAvailable !== false;
  const workspaceCommentsAvailable = review.workspaceCommentsAvailable !== false;
  if (!commentsAvailable) return null;
  const selection = payload.selection;
  const postAs = review.external?.postAs;
  return (
    <div
      data-review-annotation
      className="flex min-w-0 flex-col gap-2 p-2 font-sans text-xs"
    >
      {payload.threads.map(({ thread, state, moved }) => (
        <InlineReviewThread
          key={reviewThreadKey(thread)}
          thread={thread}
          state={state}
          moved={moved}
          operations={review.operations}
          drafts={review.drafts}
          active={active}
          viewerActorId={review.viewerActorId}
          localViewerActorId={review.localViewerActorId}
          mentionCwd={review.cwd}
        />
      ))}
      {selection &&
        (selection.mode === "selection" ? (
          <ReviewSelectionToolbar
            anchor={selection.anchor}
            active={active}
            onComment={() => {
              review.drafts.requestFocus(
                `new:${reviewSelectionKey(selection)}`,
              );
              onSelect({ ...selection, mode: "composer" });
            }}
            onCancel={() => onCancel(selection)}
          />
        ) : (
          <div className="min-w-0">
            <ReviewComposer
              store={review.drafts}
              draftKey={`new:${reviewSelectionKey(selection)}`}
              label={selection.anchor.scope === "file" ? "Comment on file" : `Comment on ${reviewRangeLabel(selection.anchor)}`}
              submitLabel={selection.postToPr ? "Post to PR" : "Comment"}
              active={active}
              mentionCwd={review.cwd}
              onSubmit={async (body, requestId) => {
                if (selection.postToPr) {
                  if (!postComment)
                    throw new Error(
                      "The PR diff changed. Refresh it before posting to PR.",
                    );
                  await postComment(selection, body);
                } else if (workspaceCommentsAvailable)
                  await review.operations.create(
                    selection.anchor,
                    body,
                    requestId,
                  );
                else throw new Error("Private workspace comments are unavailable here. Use Post to PR on its published diff.");
              }}
              onCancel={() => onCancel(selection)}
              onSubmitted={() => onCancel(selection)}
              notice={
                selection.postToPr && !postComment ? (
                  <p
                    role="status"
                    className="text-yellow-text m-0 text-xs leading-4.5"
                  >
                    The PR diff changed. Your draft is kept; select the current
                    range before posting to PR.
                  </p>
                ) : undefined
              }
              destination={
                postComment || selection.postToPr ? (
                  // Where the comment goes; the primary submit follows it.
                  <Tabs
                    value={selection.postToPr ? "pr" : "workspace"}
                    onValueChange={(value) => {
                      saveReviewCommentDestination(
                        value === "pr" ? "pr" : "workspace",
                      );
                      onSelect({ ...selection, postToPr: value === "pr" });
                    }}
                  >
                    <TabsList aria-label="Comment destination">
                      {workspaceCommentsAvailable && (
                        <TabsTrigger value="workspace">Workspace</TabsTrigger>
                      )}
                      <TabsTrigger
                        value="pr"
                        disabled={!postComment}
                        title={
                          postAs
                            ? `Posts to the pull request as ${postAs.name}`
                            : "Posts to the pull request as your GitHub account"
                        }
                      >
                        Pull request
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                ) : (
                  <span className="text-fg3 px-1 text-xs leading-4.5">
                    Workspace comment
                  </span>
                )
              }
            />
          </div>
        ))}
    </div>
  );
}
