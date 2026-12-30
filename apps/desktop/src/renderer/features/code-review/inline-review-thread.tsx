import {
  memo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { isAgentProviderId } from "@zeros/protocol/agent-providers";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  CircleX,
  Info,
  MessageSquare,
  Pencil,
  RotateCcw,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { shellOpenUrl } from "@/renderer/platform/app";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Tooltip,
} from "@/renderer/shared/ui/primitives";
import { cn } from "@/renderer/shared/ui/cn";
import { GithubIcon } from "@/renderer/shared/ui/github-icon";
import { initialsOf } from "@/renderer/shared/lib/initials";
import { ReviewMarkdown } from "./review-suggestion";
import { AgentIcon } from "@/renderer/features/agent/agent-icon";
import {
  getTeamStoreState,
  subscribeOrganizationSnapshots,
} from "@/renderer/features/team/team-store";
import { ReviewEditedMark } from "./review-edited-mark";
import { ReviewComposer } from "./review-composer";
import type { ReviewDraftStore } from "./review-draft-store";
import type { ReviewAnchorState } from "./review-anchors";
import {
  reviewRangeLabel,
  reviewThreadKey,
  type CodeReviewOperations,
  type CodeReviewThreadComment,
  type CodeReviewThreadItem,
} from "./review-thread-model";

/** A non-person author's badge; people carry none (the Human label goes),
 *  and a check names its severity in that place instead. */
function actorKind(
  thread: CodeReviewThreadItem,
  kind: CodeReviewThreadComment["author"]["kind"],
): string | null {
  if (thread.source === "check") return null;
  if (thread.source === "github" && kind === "integration") return "Bot";
  return kind === "agent"
    ? "Agent"
    : kind === "integration"
      ? "Integration"
      : null;
}

/** A check's severity icon fills the avatar slot in its colour. */
function SeverityIcon({ severity }: { severity: CodeReviewThreadItem["severity"] }) {
  const Icon =
    severity === "failure"
      ? CircleX
      : severity === "warning"
        ? TriangleAlert
        : Info;
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex size-5 shrink-0 items-center justify-center",
        severity === "failure"
          ? "text-red-text"
          : severity === "warning"
            ? "text-yellow-text"
            : "text-fg2",
      )}
    >
      <Icon className="size-4" />
    </span>
  );
}

/** People get a round photo or initials; an agent its mark on a rounded
 *  square; a review app its logo on a rounded square. Initials show until
 *  an image loads. */
function AuthorAvatar({
  name,
  kind,
  provider,
  avatarUrl,
}: {
  name: string;
  kind?: CodeReviewThreadComment["author"]["kind"];
  provider?: string;
  avatarUrl?: string | null;
}) {
  if (kind === "agent" && provider && isAgentProviderId(provider))
    return (
      <span
        aria-hidden
        className="bg-bg1-raised ring-border2 inline-flex size-5 shrink-0 items-center justify-center rounded-md ring-1 ring-inset"
      >
        <AgentIcon
          agentId={provider}
          iconUrl={null}
          size={provider === "codex" ? 14 : 13}
        />
      </span>
    );
  const square = kind === "integration";
  return (
    <Avatar
      size="xs"
      aria-hidden
      className={cn(square && "rounded-md")}
    >
      {avatarUrl ? (
        <AvatarImage
          src={avatarUrl}
          alt=""
          className={cn(square && "rounded-md")}
        />
      ) : null}
      <AvatarFallback
        className={cn("text-fg2 font-semibold", square && "rounded-md")}
      >
        {initialsOf(name)}
      </AvatarFallback>
    </Avatar>
  );
}

/** Whoever is signed in, for the avatar beside the reply field. A passive
 *  read: a thread must not start an account request. */
function useViewerIdentity(): { name: string; avatarUrl?: string | null } {
  const user = useSyncExternalStore(
    subscribeOrganizationSnapshots,
    () => getTeamStoreState().me?.user ?? null,
  );
  return {
    name: user?.displayName?.trim() || user?.email || "You",
    avatarUrl: user?.avatarUrl,
  };
}

const ReviewCommentBody = memo(function ReviewCommentBody({
  body,
  replaces,
}: {
  body: string;
  /** The thread's anchored source, so a suggested change shows what it replaces. */
  replaces?: string | undefined;
}) {
  return (
    <div
      data-review-comment-body
      className="zeros-agent-md zeros-agent-md--panel min-w-0 break-words mt-0.5 [&_.zeros-md-prose]:text-xs [&_.zeros-md-prose]:leading-5 [&_.zeros-md-prose>:first-child]:mt-0 [&_.zeros-md-prose>:last-child]:mb-0 [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:text-xs"
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <ReviewMarkdown body={body} replaces={replaces} />
    </div>
  );
});

/** A quiet line across the thread with its note in the middle. */
function ThreadDivider({ children }: { children: ReactNode }) {
  return (
    <div className="text-fg3 before:bg-border1 after:bg-border1 flex min-h-6 min-w-0 items-center gap-2.5 text-3xxs leading-4 before:h-px before:min-w-4 before:flex-1 after:h-px after:min-w-4 after:flex-1 [&>*]:shrink-0">
      {children}
    </div>
  );
}

export const InlineReviewThread = memo(function InlineReviewThread({
  thread,
  state = "current",
  moved,
  operations,
  drafts,
  active,
  viewerActorId,
  localViewerActorId,
  mentionCwd,
}: {
  thread: CodeReviewThreadItem;
  state?: ReviewAnchorState;
  /** Lines the anchored code occupies now, when edits moved it. */
  moved?: { startLine: number; endLine: number };
  operations: CodeReviewOperations;
  drafts: ReviewDraftStore;
  active: boolean;
  viewerActorId?: string;
  localViewerActorId?: string;
  /** The workspace whose files @ lists in a reply. */
  mentionCwd?: string;
}) {
  const [expandedResolved, setExpandedResolved] = useState(false);
  const draftKey = `reply:${reviewThreadKey(thread)}`;
  const [replying, setReplying] = useState(() => {
    const draft = drafts.getSnapshot(draftKey);
    return !!draft.body || draft.busy || !!draft.error;
  });
  const editKey = (commentId: string) => `edit:${reviewThreadKey(thread)}:${commentId}`;
  // An unsent edit survives a slot remount or restart like a reply does.
  const [editing, setEditing] = useState<string | null>(
    () => thread.comments.find((comment) => drafts.hasDraft(editKey(comment.id)))?.id ?? null,
  );
  const [busy, setBusy] = useState<"resolve" | "delete" | null>(null);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const surroundingCode = useRef<HTMLElement | null>(null);
  const deletionConfirmed = useRef(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const historyFlight = useRef(false);
  const viewer = useViewerIdentity();
  const replyAs = thread.replyAs === undefined ? viewer : thread.replyAs;
  const open = !thread.resolved || expandedResolved || replying;
  const first = thread.comments[0];
  const isViewer = (comment: CodeReviewThreadComment) =>
    thread.source === "workspace" &&
    comment.author.kind === "human" &&
    (comment.author.id === viewerActorId || comment.author.id === localViewerActorId);
  const authorName = (comment: CodeReviewThreadComment) => isViewer(comment) ? "You" : comment.author.name;
  const range = thread.anchorMissing
    ? "File discussion"
    : reviewRangeLabel(moved ? { ...thread.anchor, ...moved } : thread.anchor);
  const runMutation = (kind: "resolve" | "delete", action: () => Promise<void>) => {
    if (!active || busyRef.current) return;
    busyRef.current = true;
    setBusy(kind);
    setError(null);
    void action()
      .catch((failure) =>
        setError(failure instanceof Error ? failure.message : String(failure)),
      )
      .finally(() => {
        busyRef.current = false;
        setBusy(null);
      });
  };
  const setResolved = () => runMutation("resolve", async () => {
    await operations.setResolved(thread, !thread.resolved);
    setExpandedResolved(false);
    setReplying(false);
    if (!drafts.hasDraft(draftKey)) drafts.discard(draftKey);
  });
  const deleteButton = (comment: CodeReviewThreadComment, size: "inline" | "compact") => {
    if (!operations.deleteComment || !thread.canResolve || !isViewer(comment)) return null;
    return (
      <Tooltip label="Delete comment">
        <IconButton
          size={size}
          label="Delete comment"
          disabled={!active || busy !== null}
          onClick={(event) => {
            deleteTrigger.current = event.currentTarget;
            surroundingCode.current = event.currentTarget.closest<HTMLElement>("[tabindex='0']");
            deletionConfirmed.current = false;
            setError(null);
            setDeleteTarget(comment.id);
          }}
        >
          <Trash2 />
        </IconButton>
      </Tooltip>
    );
  };
  const editButton = (comment: CodeReviewThreadComment, size: "inline" | "compact") => {
    if (!operations.editComment || !thread.canResolve || !isViewer(comment)) return null;
    return (
      <Tooltip label="Edit comment">
        <IconButton
          size={size}
          label="Edit comment"
          aria-pressed={editing === comment.id}
          disabled={!active || busy !== null}
          onClick={() => {
            const key = editKey(comment.id);
            if (!drafts.hasDraft(key)) drafts.setBody(key, comment.body);
            drafts.requestFocus(key);
            setEditing(comment.id);
          }}
        >
          <Pencil />
        </IconButton>
      </Tooltip>
    );
  };
  const headIcon =
    thread.source === "github" ? (
      <GithubIcon className="text-fg3 size-3.5 shrink-0" />
    ) : (
      <MessageSquare className="text-fg3 size-3.5 shrink-0" />
    );
  const openButton = thread.url ? (
    <Tooltip
      label={
        thread.source === "github" ? "Open on GitHub" : "Open check source"
      }
    >
      <IconButton
        size="compact"
        label={
          thread.source === "github"
            ? "Open discussion on GitHub"
            : "Open check source"
        }
        onClick={() => {
          void shellOpenUrl(thread.url!).catch((failure) =>
            setError(String(failure)),
          );
        }}
      >
        <ArrowUpRight />
      </IconButton>
    </Tooltip>
  ) : null;
  const errorLine = error && (
    <p
      role="alert"
      className="text-red-text flex items-start gap-1.5 px-3 pb-3 text-3xxs leading-4 break-words"
    >
      <CircleX className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0">{error}</span>
    </p>
  );
  const commentCount = thread.commentCount ?? thread.comments.length;
  const meta = (comment: CodeReviewThreadComment) => (
    <>
      <span className="text-fg1 truncate font-medium" title={comment.author.name}>
        {authorName(comment)}
      </span>
      {actorKind(thread, comment.author.kind) && (
        <Badge className="bg-selected-bg h-4.5 px-1.5 text-2xxs">
          {actorKind(thread, comment.author.kind)}
        </Badge>
      )}
    </>
  );
  const time = (comment: CodeReviewThreadComment) => {
    const at = new Date(comment.createdAt);
    // An out-of-range stored time would make toISOString throw during render.
    if (!(comment.createdAt > 0) || Number.isNaN(at.getTime())) return null;
    return (
      <>
        <time
          dateTime={at.toISOString()}
          className="text-fg3 shrink-0 text-3xxs leading-4"
          title={at.toLocaleString()}
        >
          {at.toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
          })}
        </time>
        <ReviewEditedMark createdAt={comment.createdAt} editedAt={comment.editedAt} className="text-3xxs leading-4" />
      </>
    );
  };

  // A check annotation reads like one comment by the check: its severity
  // icon in the avatar slot, the check's name, a severity pill and the line.
  if (thread.source === "check")
    return (
      <section
        data-review-thread={reviewThreadKey(thread)}
        data-review-anchor-state={state}
        aria-label={`Check annotation on ${range}`}
        {...(!active ? { inert: "" } : {})}
        className="border-border2 bg-bg2 min-w-0 rounded-lg border font-sans text-xs leading-4.5"
      >
        <div className="flex min-w-0 flex-col gap-4 pt-3 pr-2 pb-3.5 pl-3">
          {thread.comments.map((comment) => (
            <article
              key={comment.id}
              className="grid min-w-0 grid-cols-[20px_minmax(0,1fr)] gap-x-2.5"
            >
              <SeverityIcon severity={thread.severity} />
              <div className="min-w-0">
                <div className="-mt-0.5 flex h-6 min-w-0 items-center gap-1.5">
                  {meta(comment)}
                  {thread.severity && (
                    <Badge
                      variant={
                        thread.severity === "failure"
                          ? "failure"
                          : thread.severity === "warning"
                            ? "warning"
                            : "neutral"
                      }
                      className="h-4.5 px-1.5 text-2xxs capitalize"
                    >
                      {thread.severity}
                    </Badge>
                  )}
                  <span className="text-fg3 min-w-0 truncate text-3xxs leading-4">
                    {range}
                  </span>
                  <div className="flex-1" />
                  {openButton}
                </div>
                <ReviewCommentBody body={comment.body} replaces={thread.anchor.context} />
              </div>
            </article>
          ))}
        </div>
        {errorLine}
      </section>
    );

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-review-thread={reviewThreadKey(thread)}
      data-review-anchor-state={state}
      aria-label={`Discussion on ${range}`}
      {...(!active ? { inert: "" } : {})}
      // A posted discussion sits on bg2 with a border2 edge, apart from the
      // code; its 36px head sits over a border2 rule while open. Folded, a
      // resolved one is a quieter row.
      className={cn(
        "border-border2 min-w-0 rounded-lg border font-sans text-xs leading-4.5",
        open ? "bg-bg2" : "bg-bg2/55",
      )}
    >
      <div
        className={cn(
          "text-fg2 flex min-h-9 min-w-0 items-center gap-2 py-1 pr-2 pl-3 text-3xxs leading-4 font-medium",
          open && "border-border2 border-b",
        )}
      >
        {thread.resolved ? (
          <Button
            variant="ghost"
            size="compact"
            className="-ml-1.5 min-w-0 shrink gap-2 pr-2 pl-1.5 font-normal"
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} resolved discussion`}
            onClick={() => setExpandedResolved(!open)}
          >
            <ChevronDown className={cn("text-fg3", !open && "-rotate-90")} />
            <Badge variant="success">Resolved</Badge>
            {open || !first ? (
              <span className="text-fg3 min-w-0 truncate">{range}</span>
            ) : (
              <>
                <span className="text-fg2 min-w-0 truncate" title={first.author.name}>
                  {authorName(first)}
                </span>
                <span className="text-fg3 min-w-0 truncate">
                  {commentCount === 1 ? "1 comment" : `${commentCount} comments`}
                </span>
              </>
            )}
          </Button>
        ) : (
          <>
            {headIcon}
            <span className="text-fg2 min-w-0 truncate">{thread.deleted ? "Discussion deleted" : range}</span>
          </>
        )}
        {open && state !== "current" && (
          <Badge
            className="bg-selected-bg"
            title={
              state === "outdated" ? "Code changed since this comment" : undefined
            }
          >
            {state === "outdated" ? "Outdated" : "Original range unavailable"}
          </Badge>
        )}
        <div className="flex-1" />
        {openButton}
        {thread.canResolve && (
          <Button
            size="compact"
            loading={busy === "resolve"}
            disabled={!active || busy === "delete"}
            onClick={setResolved}
          >
            {busy !== "resolve" && (thread.resolved ? <RotateCcw /> : <Check />)}
            {busy === "resolve" ? "Updating…" : thread.resolved ? "Reopen" : "Resolve"}
          </Button>
        )}
        {first && editButton(first, "compact")}
        {first && deleteButton(first, "compact")}
      </div>
      {open && !thread.deleted && (
        <div className="flex min-w-0 flex-col gap-4 px-3 py-3.5">
          {state !== "current" && thread.anchor.context && (
            <details className="group min-w-0">
              <summary className="text-fg2 hover:bg-selected-bg hover:text-fg1 -ml-1.5 inline-flex h-6 cursor-default list-none items-center gap-1 rounded-md pr-2 pl-1 text-3xxs leading-4 font-medium [&::-webkit-details-marker]:hidden">
                <ChevronRight className="text-fg3 size-3 group-open:rotate-90" />
                Original code
              </summary>
              <div className="border-border1 bg-bg1-raised mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] overflow-hidden rounded-md border font-code text-3xxs leading-5">
                {thread.anchor.context.split("\n").map((line, index) => (
                  <div key={index} className="contents">
                    <span className="text-fg3 py-px pr-2.5 pl-3 text-right tabular-nums select-none first:pt-1">
                      {thread.anchor.startLine + index}
                    </span>
                    <code className="text-fg1 py-px pr-3 pl-1 break-words whitespace-pre-wrap">
                      {line}
                    </code>
                  </div>
                ))}
              </div>
            </details>
          )}
          {thread.comments.map((comment) => (
            <article
              key={comment.id}
              className="grid min-w-0 grid-cols-[20px_minmax(0,1fr)] gap-x-2.5"
            >
              <AuthorAvatar
                name={comment.author.name}
                kind={comment.author.kind}
                provider={comment.author.provider}
                avatarUrl={comment.author.avatarUrl}
              />
              <div className="min-w-0">
                <div className="flex min-h-5 min-w-0 items-center gap-1.5">
                  {meta(comment)}
                  {time(comment)}
                  {comment !== first && editButton(comment, "inline")}
                  {comment !== first && deleteButton(comment, "inline")}
                </div>
                {editing === comment.id && operations.editComment ? (
                  <div className="mt-1.5">
                    <ReviewComposer
                      store={drafts}
                      draftKey={editKey(comment.id)}
                      originalBody={comment.body}
                      label="Edit comment"
                      showLabel={false}
                      variant="reply"
                      submitLabel="Save"
                      active={active}
                      mentionCwd={mentionCwd}
                      onSubmit={(body) => operations.editComment!(thread, comment.id, body)}
                      onCancel={() => setEditing(null)}
                      onSubmitted={() => setEditing(null)}
                    />
                  </div>
                ) : (
                  <ReviewCommentBody body={comment.body} replaces={thread.anchor.context} />
                )}
              </div>
            </article>
          ))}
          {thread.source !== "workspace" && thread.truncated && (
            <ThreadDivider>More replies are available on GitHub</ThreadDivider>
          )}
          {thread.source === "workspace" &&
            thread.commentsComplete === false && (
              <ThreadDivider>
                <span>
                  {thread.commentCount
                    ? `${thread.comments.length} of ${thread.commentCount} comments loaded`
                    : "Some replies are not loaded yet"}
                </span>
                {thread.commentsCursor && operations.loadMoreComments && (
                  <Button
                    size="compact"
                    disabled={historyBusy || !active}
                    aria-busy={historyBusy || undefined}
                    onClick={() => {
                      if (historyFlight.current) return;
                      historyFlight.current = true;
                      setHistoryBusy(true);
                      setError(null);
                      void operations.loadMoreComments!(thread)
                        .catch((failure) =>
                          setError(
                            failure instanceof Error
                              ? failure.message
                              : String(failure),
                          ),
                        )
                        .finally(() => {
                          historyFlight.current = false;
                          setHistoryBusy(false);
                        });
                    }}
                  >
                    {historyBusy ? "Loading replies…" : "Load more replies"}
                  </Button>
                )}
              </ThreadDivider>
            )}
        </div>
      )}
      {open && (replying || thread.canReply || thread.deleted) && (
        // Reply is a field in the composer look beside the avatar of whoever
        // it posts as; focusing it opens the reply box in place.
        <div className={cn("grid min-w-0 grid-cols-[20px_minmax(0,1fr)] items-start gap-x-2.5 px-3 pb-3", thread.deleted && "pt-3")}>
          <span className="mt-1.5">
            {replyAs ? <AuthorAvatar name={replyAs.name} avatarUrl={replyAs.avatarUrl} /> : null}
          </span>
          {replying || thread.deleted ? (
            <ReviewComposer
              store={drafts}
              draftKey={draftKey}
              label={`Reply to ${first?.author.name ?? "discussion"}`}
              showLabel={false}
              variant="reply"
              submitLabel={
                thread.source === "github" ? "Post reply to PR" : "Reply"
              }
              active={active}
              readOnly={thread.deleted}
              mentionCwd={mentionCwd}
              onSubmit={(body, requestId) =>
                operations.reply(thread, body, requestId)
              }
              onCancel={() => setReplying(false)}
              onSubmitted={() => setReplying(false)}
            />
          ) : (
            <Button
              aria-label="Reply"
              disabled={!active}
              className="border-border2 bg-bg1-raised text-fg3 hover:border-border3 hover:bg-bg1-raised hover:text-fg2 h-8 w-full min-w-0 justify-start px-2.5 font-normal"
              onClick={() => {
                drafts.requestFocus(draftKey);
                setReplying(true);
              }}
            >
              Reply…
            </Button>
          )}
        </div>
      )}
      {deleteTarget === null && errorLine}
      <Dialog open={active && deleteTarget !== null} onOpenChange={(open) => {
        if (!open && !busyRef.current) setDeleteTarget(null);
      }}>
        <DialogContent
          size="sm"
          showCloseButton={false}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelDeleteRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!active) return;
            const target = !deletionConfirmed.current && deleteTrigger.current?.isConnected
              ? deleteTrigger.current
              : sectionRef.current ?? surroundingCode.current;
            if (target?.isConnected) target.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Delete comment?</DialogTitle>
            <DialogDescription>
              This removes it for everyone.{deleteTarget === first?.id && commentCount > 1 ? " Replies stay." : ""}
            </DialogDescription>
          </DialogHeader>
          {errorLine}
          <DialogFooter>
            <Button ref={cancelDeleteRef} variant="ghost" disabled={busy === "delete"} onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button variant="destructive" loading={busy === "delete"}
              disabled={!operations.deleteComment || !deleteTarget ||
                !thread.comments.some(comment => comment.id === deleteTarget && isViewer(comment))}
              onClick={() => {
                const remove = operations.deleteComment;
                if (!remove || !deleteTarget) return;
                runMutation("delete", async () => {
                  await remove(thread, deleteTarget);
                  deletionConfirmed.current = true;
                  setDeleteTarget(null);
                });
              }}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
});
