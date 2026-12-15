import type {
  CodeReviewAnchor,
  CodeReviewComment,
} from "@zeros/protocol/code-review";

/** UI shape shared by durable workspace discussions, GitHub threads and checks. */
/** A comment as a thread draws it. GitHub authors also carry the avatar the
 *  engine already sanitised: a person's photo or a review app's logo. */
export type CodeReviewThreadComment = Omit<CodeReviewComment, "author"> & {
  author: CodeReviewComment["author"] & { avatarUrl?: string };
  /** When the body was last edited, if it was. */
  editedAt?: number;
};

export interface CodeReviewThreadItem {
  id: string;
  source: "workspace" | "github" | "check";
  anchor: CodeReviewAnchor;
  comments: readonly CodeReviewThreadComment[];
  resolved: boolean;
  deleted?: boolean;
  version: number | string;
  outdated?: boolean;
  anchorMissing?: boolean;
  truncated?: boolean;
  url?: string;
  severity?: "notice" | "warning" | "failure";
  canReply?: boolean;
  canResolve?: boolean;
  commentCount?: number;
  commentsComplete?: boolean;
  commentsCursor?: string;
  commentsCursorAfter?: number;
  /** Who a reply posts as when that is not the signed-in Zeros user: a GitHub
   *  thread replies through the connected GitHub account. Null when that
   *  account is unknown, so the reply row shows no avatar. */
  replyAs?: { name: string; avatarUrl?: string | null } | null;
}

export interface CodeReviewExternalSource {
  threads: readonly CodeReviewThreadItem[];
  loading?: boolean;
  error?: Error | string | null;
  notice?: string | null;
  reply?: (thread: CodeReviewThreadItem, body: string) => Promise<void>;
  setResolved?: (
    thread: CodeReviewThreadItem,
    resolved: boolean,
  ) => Promise<void>;
  /** Opaque exact provider/workspace/PR/base/head identity of the rendered diff. */
  confirmedRevision?: string;
  postComment?: (anchor: CodeReviewAnchor, body: string) => Promise<void>;
  /** Posts a comment selected on a local comparison (the Changes tab) after
   *  matching its lines against the published pull request diff. */
  postMappedComment?: (
    anchor: CodeReviewAnchor,
    body: string,
    /** The displayed text of one line on the anchor's side, if shown. */
    localLine: (line: number) => string | null,
    /** Rechecked after the PR diff read, just before posting: the live
     *  comparison still shows the captured text for the same PR. */
    stillCurrent: () => boolean,
  ) => Promise<void>;
  /** The pull request a mapped comment posts to; a draft keeps the one it
   *  was opened for and refuses to post anywhere else. */
  mappedTarget?: string;
  /** The GitHub account a new comment posts as, when known. */
  postAs?: { name: string; avatarUrl?: string | null } | null;
  /** Kept explicit for adapters that supply a destination-specific composer. */
  createLabel?: string;
}

export interface CodeReviewOperations {
  create: (
    anchor: CodeReviewAnchor,
    body: string,
    requestId: string,
  ) => Promise<void>;
  reply: (
    thread: CodeReviewThreadItem,
    body: string,
    requestId: string,
  ) => Promise<void>;
  setResolved: (
    thread: CodeReviewThreadItem,
    resolved: boolean,
  ) => Promise<void>;
  deleteComment?: (thread: CodeReviewThreadItem, commentId: string) => Promise<void>;
  /** Present when the workspace store can edit a person's own comments. */
  editComment?: (thread: CodeReviewThreadItem, commentId: string, body: string) => Promise<void>;
  loadMoreComments?: (thread: CodeReviewThreadItem) => Promise<void>;
}

export const EMPTY_REVIEW_THREADS: readonly CodeReviewThreadItem[] =
  Object.freeze([]);

export function reviewThreadKey(
  thread: Pick<CodeReviewThreadItem, "id" | "source">,
): string {
  return `${thread.source}:${thread.id}`;
}

const renderVersions = new WeakMap<CodeReviewThreadItem, string>();
/** Loading history changes the rendered snapshot without a server mutation. */
export function reviewThreadRenderVersion(
  thread: CodeReviewThreadItem,
): string {
  let version = renderVersions.get(thread);
  if (!version) {
    version = JSON.stringify([
      thread.version,
      thread.resolved,
      thread.deleted,
      thread.outdated,
      thread.anchorMissing,
      thread.truncated,
      thread.commentCount,
      thread.commentsComplete,
      thread.commentsCursor,
      thread.comments.map((comment) => [comment.id, comment.editedAt]),
    ]);
    renderVersions.set(thread, version);
  }
  return version;
}

export function reviewRangeLabel(anchor: CodeReviewAnchor): string {
  if (anchor.scope === "file") return "Whole file";
  const side =
    anchor.side === "old" ? "Old " : anchor.side === "new" ? "New " : "";
  return anchor.startLine === anchor.endLine
    ? `${side}line ${anchor.startLine}`
    : `${side}lines ${anchor.startLine}–${anchor.endLine}`;
}
