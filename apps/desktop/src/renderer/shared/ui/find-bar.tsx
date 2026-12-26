// The one find bar: chat and terminals open the same field, count and keys, so
// ⌘F reads and behaves alike wherever the cursor is. It owns no search. The
// surface under it finds, highlights and scrolls, and passes the result in.

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";

import { matchesShortcutLetter } from "@/renderer/shared/lib/shortcut-letter";
import { cn } from "@/renderer/shared/ui/cn";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Input } from "@/renderer/shared/ui/primitives/input";
import { Toolbar } from "@/renderer/shared/ui/primitives/toolbar";
import { Tooltip } from "@/renderer/shared/ui/primitives/tooltip";

/** A very common word is counted up to here and then reads "1,000+". */
export const FIND_COUNT_LIMIT = 1_000;
/** Only a search that takes longer than this shows a spinner. */
const SPINNER_DELAY_MS = 300;

export interface FindResult {
  /** The current match, counted from 1. 0 when none is current. */
  position: number;
  total: number;
  /** Part of the content is not searched yet, so there may be more. */
  more?: boolean;
  searching?: boolean;
}

export const NO_FIND_RESULT: FindResult = { position: 0, total: 0 };

const formatCount = (count: number) => count.toLocaleString("en-US");

/** "4 of 6", "6+" while more may follow, "1,000+", "No matches". */
export function findCountLabel(query: string, { position, total, more, searching }: FindResult): string {
  if (!query.trim()) return "";
  if (total === 0) return more || searching ? "" : "No matches";
  const capped = total > FIND_COUNT_LIMIT;
  const count = `${formatCount(Math.min(total, FIND_COUNT_LIMIT))}${capped || more ? "+" : ""}`;
  return position > 0 && position <= FIND_COUNT_LIMIT ? `${formatCount(position)} of ${count}` : count;
}

type FindKeyEvent = Pick<
  globalThis.KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing"
>;

/** ⌘F. Control stays with the shell and the text field: ⌃F moves the caret or
 * pages in Vim. */
export function isFindShortcut(event: FindKeyEvent): boolean {
  return !event.isComposing && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey &&
    matchesShortcutLetter(event, "f");
}

/** ⌘G is the next match and ⇧⌘G the one before. */
export function findStepShortcut(event: FindKeyEvent): 1 | -1 | null {
  if (event.isComposing || !event.metaKey || event.ctrlKey || event.altKey || !matchesShortcutLetter(event, "g")) return null;
  return event.shiftKey ? -1 : 1;
}

export interface FindBarProps {
  /** What is searched, "Find in chat". Names the field and its placeholder. */
  label: string;
  query: string;
  onQueryChange: (query: string) => void;
  result: FindResult;
  onStep: (direction: 1 | -1) => void;
  onClose: () => void;
  /** Changes on each ⌘F: the field takes focus with its text selected. */
  focusRequest: number;
  className?: string;
}

export function FindBar({ label, query, onQueryChange, result, onStep, onClose, focusRequest, className }: FindBarProps) {
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, [focusRequest]);

  const [slow, setSlow] = useState(false);
  const searching = result.searching === true;
  useEffect(() => {
    if (!searching) {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), SPINNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [searching]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const native = event.nativeEvent;
    if (native.isComposing) return;
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
    const step = findStepShortcut(native) ??
      (plain && event.key === "Enter" && event.target === input.current ? (event.shiftKey ? -1 : 1) : null);
    // ⌘W closes the nearest thing, which is this bar, not the tab under it.
    const closes = (plain && !event.shiftKey && event.key === "Escape") ||
      (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.code === "KeyW");
    if (isFindShortcut(native)) input.current?.select();
    else if (step) onStep(step);
    else if (closes) onClose();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const count = findCountLabel(query, result);
  const empty = result.total === 0 && !result.more;
  return (
    <Toolbar
      role="search"
      aria-label={label}
      data-find-bar=""
      className={cn("w-95 max-w-full bg-bg2", className)}
      onKeyDown={onKeyDown}
    >
      <span className="text-fg3 flex size-7 shrink-0 items-center justify-center" aria-hidden="true">
        {slow ? <ZerosSpinner size={14} /> : <Search className="size-3.5" />}
      </span>
      <Input
        ref={input}
        aria-label={label}
        placeholder={label}
        value={query}
        onChange={(event) => onQueryChange(event.currentTarget.value)}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        className="-ml-1 h-7 flex-1 border-transparent px-0 hover:border-transparent"
      />
      <span role="status" className="text-fg3 shrink-0 px-1.5 text-xs leading-4.5 whitespace-nowrap tabular-nums">
        {count}
      </span>
      <Tooltip label="Previous match" shortcut="⇧⌘G">
        <IconButton label="Previous match" disabled={empty} onClick={() => onStep(-1)}>
          <ChevronUp />
        </IconButton>
      </Tooltip>
      <Tooltip label="Next match" shortcut="⌘G">
        <IconButton label="Next match" disabled={empty} onClick={() => onStep(1)}>
          <ChevronDown />
        </IconButton>
      </Tooltip>
      <Tooltip label="Close" shortcut="Esc">
        <IconButton label="Close find" onClick={onClose}>
          <X />
        </IconButton>
      </Tooltip>
    </Toolbar>
  );
}
