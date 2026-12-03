// ──────────────────────────────────────────────────────────
// PrPicker — "#" autocomplete for referencing a GitHub PR
// ──────────────────────────────────────────────────────────
//
// Sibling of MentionPicker / SlashCommandPicker. Triggers on a "#" at a
// word boundary (like @-mentions); the parent (the composer editor,
// use-composer-editor.tsx) detects the trigger, fetches the repo's open
// PRs once via ghPrList, filters by the typed query, and on pick splices
// "#<number> " into the prompt.
// ──────────────────────────────────────────────────────────

import { cn } from "../../shared/ui/cn";
import { PICKER_EMPTY_CLS, PICKER_HEADER_CLS, PICKER_LIST_CLS, PICKER_ROW_CLS, PICKER_WRAP_CLS } from "./picker-recipe";
import { useEffect, useRef } from "react";
import { GitPullRequest } from "lucide-react";

import { Button } from "../../shared/ui";
import type { SuggestionStatus } from "./composer-editor/suggestion";

export interface PrPickerItem {
  number: number;
  title: string;
}

export interface HashTrigger {
  start: number;
  end: number;
  query: string;
}

/** Detect a `#<query>` PR reference at a word boundary before the caret.
 *  Mirrors detectMentionTrigger so "#" behaves like "@". */
export function detectHashTrigger(
  text: string,
  caret: number,
): HashTrigger | null {
  let i = caret - 1;
  while (i >= 0) {
    const ch = text[i];
    if (ch === "#") {
      const before = i > 0 ? text[i - 1] : "";
      if (before && !/\s/.test(before)) return null;
      // Only fire while the query is empty or PR-reference-shaped (digits /
      // word chars) — a "#" with a space after it is just text.
      const query = text.slice(i + 1, caret);
      if (/\s/.test(query)) return null;
      return { start: i, end: caret, query };
    }
    if (/\s/.test(ch)) return null;
    i -= 1;
  }
  return null;
}

/** Filter PRs by number prefix or title substring (case-insensitive). */
export function filterPrs(prs: PrPickerItem[], query: string): PrPickerItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return prs.slice(0, 10);
  return prs
    .filter(
      (pr) =>
        String(pr.number).startsWith(q) || pr.title.toLowerCase().includes(q),
    )
    .slice(0, 10);
}

export function PrPicker({
  items,
  status = "ready",
  highlightIndex,
  onHover,
  onPick,
  listId,
}: {
  items: PrPickerItem[];
  /** Load state of the PR fetch (drives the empty-row copy). */
  status?: SuggestionStatus;
  highlightIndex: number;
  onHover: (index: number) => void;
  onPick: (item: PrPickerItem) => void;
  /** DOM id for the listbox; rows are `${listId}-${index}`. */
  listId?: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = listRef.current?.children[highlightIndex] as
      | HTMLElement
      | undefined;
    if (node) node.scrollIntoView({ block: "nearest" });
  }, [highlightIndex]);

  // Rendered inside the shared picker popover, like the @ and / pickers.
  const menuWrap = PICKER_WRAP_CLS;

  if (items.length === 0) {
    if (status === "loading") {
      return (
        <div className={menuWrap} aria-busy="true">
          <div className="h-8" />
        </div>
      );
    }
    const emptyLabel =
      status === "error"
        ? "Couldn't load pull requests."
        : "No open pull requests.";
    return (
      <div className={menuWrap}>
        <div className={PICKER_EMPTY_CLS}>{emptyLabel}</div>
      </div>
    );
  }

  return (
    <div className={menuWrap}>
      <div className={PICKER_HEADER_CLS}>
        Pull request · {items.length} result{items.length === 1 ? "" : "s"}
      </div>
      <div ref={listRef} id={listId} role="listbox" aria-label="Pull requests" className={PICKER_LIST_CLS}>
        {items.map((pr, i) => {
          const active = i === highlightIndex;
          return (
            <Button
              key={pr.number}
              variant="ghost"
              type="button"
              role="option"
              id={listId ? `${listId}-${i}` : undefined}
              aria-selected={active}
              tabIndex={-1}
              onMouseEnter={() => onHover(i)}
              onMouseDown={(e) => {
                // mousedown (not click) so we beat the textarea blur.
                e.preventDefault();
                onPick(pr);
              }}
              data-selected={active || undefined}
              className={cn(PICKER_ROW_CLS, active && "[&_[data-icon]]:text-green-text")}
            >
              <GitPullRequest
                data-icon
                className="text-fg2 h-3.5 w-3.5 shrink-0"
              />
              <span className="text-fg2 shrink-0 text-xs tabular-nums">
                #{pr.number}
              </span>
              <span className="text-fg1 min-w-0 flex-1 overflow-hidden text-xs text-ellipsis whitespace-nowrap">
                {pr.title}
              </span>
            </Button>
          );
        })}
      </div>
    </div>
  );
}
