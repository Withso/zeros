// ──────────────────────────────────────────────────────────
// ReviewChangesSection — the Review tab's Changes sub-tab
// ──────────────────────────────────────────────────────────
//
// The PR's published head diff as
// stacked, collapsible file cards: header (status chip · path · ±counts ·
// viewed toggle) + the @pierre diff body. Diff bodies mount lazily (only
// while expanded) so a 100-file PR stays snappy; marking a file viewed
// collapses it, GitHub-style. Fetching lives in the parent (ReviewView) so
// the sub-nav's file count and this list always agree.

import React, { useEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { ChevronsDownUp, ChevronsUpDown } from "lucide-react";

import { Tooltip } from "@/renderer/shared/ui/primitives";
import { cn } from "@/renderer/shared/ui/cn";
import { ReviewPatchDiff } from "@/renderer/features/code-review/review-code-view";
import { ReviewFeedback } from "@/renderer/features/code-review/review-feedback";
import { useStackedDiffSelection } from "@/renderer/features/code-review/use-diff-selection";
import { useCodeReview } from "@/renderer/features/code-review/use-code-review";
import type { CodeReviewExternalSource } from "@/renderer/features/code-review/review-thread-model";
import type { ChangedFile } from "./changes-parse";
import {
  Centered,
  DiffStat,
  ErrorCallout,
  FilePathLabel,
  RowChevron,
  ViewedToggle,
} from "./review-shared-components";

/** Above this many files the cards start collapsed — expanding 60 diffs at
 *  once is a scroll cliff, not a review. */
const AUTO_EXPAND_MAX_FILES = 25;

const STATUS_CHIP: Partial<
  Record<ChangedFile["status"], { label: string; cls: string }>
> = {
  added: { label: "New", cls: "bg-green-bg text-green-on-bg" },
  untracked: { label: "New", cls: "bg-green-bg text-green-on-bg" },
  deleted: { label: "Deleted", cls: "bg-red-bg text-red-on-bg" },
  renamed: { label: "Renamed", cls: "bg-violet-bg text-violet-on-bg" },
};

export function ReviewChangesSection({
  files,
  loading,
  error,
  baseBranch,
  onRetry,
  cwd,
  workspaceId,
  active = true,
  refreshKey = 0,
  reviewExternal,
}: {
  files: ChangedFile[];
  loading: boolean;
  error: string | null;
  baseBranch: string;
  onRetry: () => void;
  cwd?: string;
  workspaceId?: string | null;
  active?: boolean;
  refreshKey?: number;
  reviewExternal?: CodeReviewExternalSource;
}) {
  const review = useCodeReview({
    cwd,
    workspaceId,
    active,
    refreshKey,
    external: reviewExternal,
  });
  // Per-path UI state survives silent refreshes (files array identity churns).
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [viewed, setViewed] = useState<Set<string>>(new Set());
  const autoCollapsed = files.length > AUTO_EXPAND_MAX_FILES;
  const { cards, redrawn } = useStackedDiffSelection(active, files, collapsed);

  // Seed collapse state per file-set: on a big PR everything starts
  // collapsed. A live refresh that adds/removes files only seeds the NEW
  // paths (auto-collapse when big) and prunes gone ones — the user's manual
  // expand/collapse choices on existing files survive the refresh.
  const signature = useMemo(() => files.map((f) => f.path).join("\n"), [files]);
  const seenPaths = useRef<Set<string> | null>(null);
  useEffect(() => {
    const paths = new Set(files.map((f) => f.path));
    const seen = seenPaths.current;
    if (seen === null) {
      seenPaths.current = paths;
      setCollapsed(autoCollapsed ? new Set(paths) : new Set());
      return;
    }
    seenPaths.current = paths;
    setCollapsed((prev) => {
      const next = new Set<string>();
      for (const p of prev) if (paths.has(p)) next.add(p);
      if (autoCollapsed) {
        for (const p of paths) if (!seen.has(p)) next.add(p);
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- signature is the files identity
  }, [signature, autoCollapsed]);

  if (loading && files.length === 0)
    return (
      <>
        <div className="min-h-24" aria-busy="true" />
        <ReviewFeedback review={review} />
      </>
    );
  if (error && files.length === 0)
    return (
      <div className="p-3">
        <ErrorCallout text={error} onRetry={onRetry} />
        <ReviewFeedback review={review} />
      </div>
    );
  if (files.length === 0)
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1">
          <Centered>
            No changes vs {baseBranch}. New commits appear here as the branch
            moves.
          </Centered>
        </div>
        <ReviewFeedback review={review} />
      </div>
    );

  const totals = files.reduce(
    (acc, f) => {
      acc.additions += f.additions;
      acc.deletions += f.deletions;
      return acc;
    },
    { additions: 0, deletions: 0 },
  );
  const allCollapsed = files.every((f) => collapsed.has(f.path));

  const toggle = (path: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const toggleViewed = (path: string) =>
    setViewed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
        setCollapsed((c) => {
          const n = new Set(c);
          n.delete(path);
          return n;
        });
      } else {
        next.add(path);
        // GitHub behavior: viewed → collapse the card out of the way.
        setCollapsed((c) => new Set(c).add(path));
      }
      return next;
    });

  return (
    <div ref={cards} className="flex flex-col gap-2 p-3">
      {/* Summary row */}
      <div className="flex items-center gap-2 px-0.5">
        <span className="text-fg1 text-xs font-medium">
          {files.length} {files.length === 1 ? "file" : "files"} changed
        </span>
        <DiffStat additions={totals.additions} deletions={totals.deletions} />
        {viewed.size > 0 && (
          <span className="text-fg3 text-xs tabular-nums">
            {viewed.size}/{files.length} viewed
          </span>
        )}
        <div className="flex-1" />
        <Tooltip
          label={allCollapsed ? "Expand all" : "Collapse all"}
        >
          <IconButton
            size="standard"
            label={allCollapsed ? "Expand all" : "Collapse all"}
            onClick={() =>
              setCollapsed(
                allCollapsed ? new Set() : new Set(files.map((f) => f.path)),
              )
            }
          >
            {allCollapsed ? (
              <ChevronsUpDown className="size-3.5" />
            ) : (
              <ChevronsDownUp className="size-3.5" />
            )}
          </IconButton>
        </Tooltip>
      </div>
      {error && <ErrorCallout text={error} onRetry={onRetry} />}
      <ReviewFeedback review={review} />

      {files.map((f) => {
        const open = !collapsed.has(f.path);
        const chip = STATUS_CHIP[f.status];
        const isViewed = viewed.has(f.path);
        return (
          <div
            key={f.path}
            data-diff-file={f.path}
            className={cn(
              "border-border1 overflow-hidden rounded-lg border",
              isViewed && "opacity-70",
            )}
          >
            <button
              type="button"
              onClick={() => toggle(f.path)}
              aria-expanded={open}
              className={cn(
                "hover:bg-bg1-hover flex h-9 w-full items-center gap-2 px-2.5 text-left transition-colors duration-fast ease-out",
                open && "border-border1 border-b",
              )}
            >
              <RowChevron open={open} />
              <span className="text-fg2 min-w-0 font-mono text-xs">
                <FilePathLabel path={f.path} oldPath={f.oldPath} />
              </span>
              {chip && (
                <span
                  className={cn(
                    "text-xxs shrink-0 rounded-sm px-1.5 py-0.5 font-medium",
                    chip.cls,
                  )}
                >
                  {chip.label}
                </span>
              )}
              <div className="flex-1" />
              <DiffStat additions={f.additions} deletions={f.deletions} />
              <ViewedToggle
                viewed={isViewed}
                onToggle={() => toggleViewed(f.path)}
              />
            </button>
            {open &&
              (f.binary ? (
                <Centered>Binary file — no textual diff.</Centered>
              ) : f.patch ? (
                // content-visibility bounds this surface the way turn
                // containers bound the transcript (turn-container.tsx): a PR
                // auto-expands up to 25 unvirtualized diffs, and without the
                // boundary every off-screen one paid style/layout on each
                // scroll and seam-drag frame. `auto` remembers the rendered
                // height once measured; 240px estimates a never-rendered one.
                <div className="[contain-intrinsic-size:auto_0px_auto_240px] [content-visibility:auto]">
                  <ReviewPatchDiff
                    path={f.path}
                    patch={f.patch}
                    review={review}
                    active={active}
                    confirmedRevision={reviewExternal?.confirmedRevision}
                    onRedraw={redrawn}
                  />
                </div>
              ) : (
                <Centered>No textual diff to show.</Centered>
              ))}
          </div>
        );
      })}
    </div>
  );
}
