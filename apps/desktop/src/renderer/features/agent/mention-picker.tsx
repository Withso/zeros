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
import { Button } from "../../shared/ui";

interface MentionPickerProps {
  items: MentionItem[];
  /** Load state of the workspace file list (drives the empty-row copy). */
  status?: SuggestionStatus;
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
};

export function MentionPicker({
  items,
  status = "ready",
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

  if (items.length === 0) {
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
        Mention · {items.length} result{items.length === 1 ? "" : "s"}
      </div>
      <div ref={listRef} id={listId} role="listbox" aria-label="Files" className={PICKER_LIST_CLS}>
        {items.map((item, i) => {
          const active = i === highlightIndex;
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
              onMouseEnter={() => onHover(i)}
              onMouseDown={(e) => {
                // mousedown (not click) so we beat the textarea blur.
                e.preventDefault();
                onPick(item);
              }}
              className={PICKER_ROW_CLS}
            >
              {/* Single-line row like the slash picker: the Files-tab colored
                  file-type glyph, name, dir hint inline, kind label trailing. */}
              <FileTypeIcon
                name={item.query}
                kind={item.kind}
                size={14}
                className="shrink-0"
              />
              <div className="flex min-w-0 flex-1 items-baseline gap-2">
                <span className={PICKER_NAME_CLS}>{item.label}</span>
                {item.hint && <span className={PICKER_HINT_CLS}>{item.hint}</span>}
              </div>
              <span className={PICKER_KIND_CLS}>{KIND_LABEL[item.kind]}</span>
            </Button>
          );
        })}
      </div>
    </div>
  );
}
