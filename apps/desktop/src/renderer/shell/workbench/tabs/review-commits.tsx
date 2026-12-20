// ──────────────────────────────────────────────────────────
// ReviewCommitsSection — the Review tab's Commits sub-tab
// ──────────────────────────────────────────────────────────
//
// The PR's commits (GitHub's list — authoritative even when the local branch
// is behind) under recency buckets (Today / Yesterday / Last 7 days / Last 30
// days / month), newest first. Rows are summaries only — author(s), age, file
// count, ±stats, the chat that made the commit when a recorded turn did, its
// combined check result and the short SHA, with Copy and Open on hover. The
// diff itself lives in the Changes tab, so nothing here reads the object store.

import React, { useMemo } from "react";
import { ArrowUpRight, Copy } from "lucide-react";

import type { PrCommitSummary } from "../../../platform/git";
import { IconButton, Tooltip } from "@/renderer/shared/ui/primitives";
import { SkeletonLine } from "@/renderer/shared/ui/primitives/skeleton";
import {
  commitAuthorsLabel,
  groupCommitsByRecency,
  relTime,
} from "./review-model";
import {
  AuthorAvatar,
  CommitChecksGlyph,
  DiffStat,
  ErrorCallout,
  ReviewTextLink,
} from "./review-shared-components";
import { copyWithToast } from "../../pr/copy-with-toast";
import type { ReviewCommitChat } from "./review-commit-chats";

export function ReviewCommitsSection({
  commits,
  loading,
  error,
  prUrl,
  onRetry,
  chats,
  onOpenChat,
  incoming = false,
}: {
  commits: PrCommitSummary[] | null;
  loading: boolean;
  error: string | null;
  /** A newer commit may be on its way (cloud, after a push): one placeholder row tops the newest group. Counts move
   *  with real rows only. */
  incoming?: boolean;
  /** The pull request's page; a commit opens beneath it. */
  prUrl: string | null;
  onRetry: () => void;
  /** sha → the chat whose turn made the commit. */
  chats?: ReadonlyMap<string, ReviewCommitChat>;
  onOpenChat?: (chatId: string) => void;
}) {
  const groups = useMemo(() => groupCommitsByRecency(commits ?? []), [commits]);

  if (loading && !commits) return <div className="min-h-24" aria-busy="true" />;
  if (error && !commits) return <ErrorCallout text={error} onRetry={onRetry} />;
  if (!commits) return null;
  if (commits.length === 0)
    return (
      <p className="text-fg3 m-0 text-xs">No commits on this pull request yet.</p>
    );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {groups.map((g, index) => (
        <section key={g.label} aria-label={g.label} className="flex min-w-0 flex-col">
          <div className="flex h-8 items-center gap-1.5 text-xs">
            <span className="text-fg2">{g.label}</span>
            <span className="text-fg3 tabular-nums">{g.commits.length}</span>
          </div>
          <div className="-mx-2.5 flex min-w-0 flex-col">
            {incoming && index === 0 && <IncomingCommitRow />}
            {g.commits.map((c) => (
              <CommitRow
                key={c.sha}
                commit={c}
                prUrl={prUrl}
                chat={chats?.get(c.sha)}
                onOpenChat={onOpenChat}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

/** A commit row's final geometry with no text: the avatar, the message and byline lines (each a `text-xs` line box,
 *  as the message and the byline's line counts are), and the SHA chip. */
function IncomingCommitRow() {
  return (
    <div data-review-commit-incoming="" aria-busy="true" className="flex min-h-13 min-w-0 items-center gap-2.5 px-2.5 py-2">
      <SkeletonLine className="size-5 rounded-full" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-xs">
        <span className="flex h-lh items-center"><SkeletonLine className="w-56 max-w-full" /></span>
        <span className="flex h-lh items-center"><SkeletonLine className="w-36 max-w-full" /></span>
      </span>
      <SkeletonLine className="h-5 w-15 rounded-sm" />
    </div>
  );
}

function CommitRow({
  commit: c,
  prUrl,
  chat,
  onOpenChat,
}: {
  commit: PrCommitSummary;
  prUrl: string | null;
  chat?: ReviewCommitChat;
  onOpenChat?: (chatId: string) => void;
}) {
  const files =
    c.changedFiles != null
      ? `${c.changedFiles} ${c.changedFiles === 1 ? "file" : "files"}`
      : null;
  const changed = (c.additions ?? 0) > 0 || (c.deletions ?? 0) > 0;
  return (
    <div
      data-review-commit={c.abbreviatedSha}
      className="group hover:bg-bg1-hover flex min-h-13 min-w-0 items-center gap-2.5 rounded-md px-2.5 py-2 transition-colors duration-fast ease-out"
    >
      <span className="flex shrink-0 -space-x-1.5">
        <AuthorAvatar
          login={c.authorLogin ?? c.authorName}
          avatarUrl={c.authorAvatarUrl}
          className="ring-bg1 size-5 ring-1"
        />
        {c.coAuthors.map((a) => (
          <AuthorAvatar
            key={a.name}
            login={a.name}
            avatarUrl={a.avatarUrl}
            className="ring-bg1 size-5 ring-1"
          />
        ))}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-fg1 truncate text-xs">{c.message.split("\n")[0]}</span>
        <span className="text-fg3 text-3xxs flex min-w-0 items-center gap-1 leading-4">
          <span className="text-fg2 min-w-0 truncate">{commitAuthorsLabel(c)}</span>
          <span className="shrink-0">· {relTime(c.date)}</span>
          {files && <span className="shrink-0">· {files}</span>}
          {changed && (
            <>
              <span className="shrink-0">·</span>
              <DiffStat additions={c.additions ?? 0} deletions={c.deletions ?? 0} />
            </>
          )}
          {chat && onOpenChat && (
            <>
              <span className="shrink-0">·</span>
              <ReviewTextLink onClick={() => onOpenChat(chat.chatId)} label={`Open the chat ${chat.title}`}>
                {chat.title}
              </ReviewTextLink>
            </>
          )}
        </span>
      </div>
      <span className="flex shrink-0 items-center opacity-0 transition-opacity duration-fast ease-out group-focus-within:opacity-100 group-hover:opacity-100">
        <Tooltip label="Copy SHA">
          <IconButton
            size="compact"
            label={`Copy ${c.abbreviatedSha}`}
            className="text-fg3"
            onClick={() => copyWithToast(c.sha, "commit SHA")}
          >
            <Copy aria-hidden />
          </IconButton>
        </Tooltip>
        {prUrl && (
          <Tooltip label="Open on the pull request">
            <IconButton asChild size="compact" label={`Open ${c.abbreviatedSha}`} className="text-fg3">
              <a href={`${prUrl}/commits/${c.sha}`} target="_blank" rel="noreferrer">
                <ArrowUpRight aria-hidden />
              </a>
            </IconButton>
          </Tooltip>
        )}
      </span>
      <CommitChecksGlyph checks={c.checks} />
      <span className="bg-bg2 text-fg2 text-3xxs shrink-0 rounded-sm px-1.5 font-mono leading-5">
        {c.abbreviatedSha}
      </span>
    </div>
  );
}
