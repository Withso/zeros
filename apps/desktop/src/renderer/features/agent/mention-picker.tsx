// ──────────────────────────────────────────────────────────
// MentionPicker — autocomplete popover for the agent composer
// ──────────────────────────────────────────────────────────
//
// Dumb list + keyboard nav. Parent owns the composer text, detects the
// trigger, and passes us the filtered items. On pick we call back with
// the chosen item; parent handles text splicing.
// ──────────────────────────────────────────────────────────

import { PICKER_EMPTY_CLS, PICKER_HEADER_CLS, PICKER_HINT_CLS, PICKER_KIND_CLS, PICKER_LIST_CLS, PICKER_NAME_CLS, PICKER_ROW_CLS, PICKER_WRAP_CLS } from "./picker-recipe";
import React, { useEffect, useRef } from "react";
import type { MentionItem, MentionKind } from "./mentions";
import type { SuggestionStatus } from "./composer-editor/suggestion";
// Same colored file-type glyphs as the Files tab + the inline pills.
import { FileTypeIcon } from "./composer-editor/file-type-icon";
import { normalizeWorkspacePathQuery, workspacePathMatch } from "@zeros/protocol/workspace-paths";
import { Button } from "../../shared/ui";
import { Bot, SquareTerminal } from "lucide-react";
import { MatchedText } from "../../shared/ui/matched-text";

interface MentionPickerProps {
  items: MentionItem[];
  /** Load state of the workspace file list (drives the empty-row copy). */
  status?: SuggestionStatus;
  /** The typed @ query; its matched letters are bold in each row. */
  query?: string;
  highlightIndex: number;
  onHover: (index: number) => void;
  onPick: (item: MentionItem) => void;
  /** DOM id for the listbox; rows are `${listId}-${index}` so the editor can
   *  point aria-activedescendant at the highlighted one. */
  listId?: string;
}

const KIND_LABEL: Record<MentionKind, string> = {
  selection: "Selection",
  file: "File",
  folder: "Folder",
  agent: "Agent",
  terminal: "Terminal",
  "terminal-command": "Command",
};

export function MentionPicker({
  items,
  status = "ready",
  query = "",
  highlightIndex,
  onHover,
  onPick,
  listId,
}: MentionPickerProps) {
  const listRef = useRef<HTMLDivElement>(null);

  // Keep the active item scrolled into view as the highlight moves.
  useEffect(() => {
    const node = listRef.current?.children[highlightIndex] as
      | HTMLElement
      | undefined;
    if (node) {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [highlightIndex]);

  const menuWrap = PICKER_WRAP_CLS;
  const normalized = normalizeWorkspacePathQuery(query);
  // A row's path is `${hint}/${label}`, so one set of path indexes covers both.
  const matches = (item: MentionItem): ReadonlySet<number> =>
    item.kind !== "file" && item.kind !== "folder" ? NO_MATCH
      : new Set(workspacePathMatch(normalized, { path: item.query, kind: item.kind }) ?? []);

  // A list growing under a stationary pointer must keep the keyboard choice.
  const remote = status === "remote-ready" || status === "truncated";
  const capped = "Showing the first 20,000 files";
  if (items.length === 0) {
    if (status === "loading-files" || status === "truncated") {
      const loading = status === "loading-files";
      return <div className={menuWrap} aria-busy={loading}>
        <div className={PICKER_EMPTY_CLS}>{loading ? "Loading files" : capped}</div>
      </div>;
    }
    if (status === "loading") {
      return (
        <div className={menuWrap} aria-busy="true">
          <div className="h-8" />
        </div>
      );
    }
    const emptyLabel =
      status === "error" ? "Couldn't load files." : "No matches.";
    return (
      <div className={menuWrap}>
        <div className={PICKER_EMPTY_CLS}>{emptyLabel}</div>
      </div>
    );
  }

  return (
    <div className={menuWrap}>
      <div className={PICKER_HEADER_CLS}>
        {status === "truncated" ? capped : <>Mention · {items.length} result{items.length === 1 ? "" : "s"}</>}
      </div>
      <div ref={listRef} id={listId} role="listbox" aria-label="Files" className={PICKER_LIST_CLS}>
        {items.map((item, i) => {
          const active = i === highlightIndex;
          const matched = matches(item);
          return (
            <Button
              key={item.id}
              variant="ghost"
              type="button"
              role="option"
              id={listId ? `${listId}-${i}` : undefined}
              aria-selected={active}
              tabIndex={-1}
              data-selected={active || undefined}
              onMouseEnter={remote ? undefined : () => onHover(i)}
              onMouseMove={remote ? () => onHover(i) : undefined}
              onMouseDown={(e) => {
                // mousedown (not click) so we beat the textarea blur.
                e.preventDefault();
                onPick(item);
              }}
              className={PICKER_ROW_CLS}
            >
              {/* Single-line row like the slash picker: the Files-tab colored
                  file-type glyph, name, dir hint inline, kind label trailing. */}
              {item.kind === "agent" ? <Bot aria-hidden="true" className="text-fg2 size-3.5 shrink-0" />
                : item.kind === "terminal" || item.kind === "terminal-command" ? <SquareTerminal aria-hidden="true" className="text-fg2 size-3.5 shrink-0" />
                : <FileTypeIcon
                name={item.query}
                kind={item.kind}
                size={14}
                className="shrink-0"
              />}
              <div className="flex min-w-0 flex-1 items-baseline gap-2">
                <span className={PICKER_NAME_CLS}>
                  <MatchedText text={item.label} from={item.hint ? item.hint.length + 1 : 0} matches={matched} />
                </span>
                {item.hint && <span className={PICKER_HINT_CLS}>
                  <MatchedText text={item.hint} from={0} matches={matched} />
                </span>}
              </div>
              <span className={PICKER_KIND_CLS}>{KIND_LABEL[item.kind]}</span>
            </Button>
          );
        })}
      </div>
    </div>
  );
}

const NO_MATCH: ReadonlySet<number> = new Set();
