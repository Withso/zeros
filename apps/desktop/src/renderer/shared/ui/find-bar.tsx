// The one find bar, so ⌘F reads and behaves alike wherever the cursor is. It
// owns no search. The surface under it finds, highlights and scrolls, and
// passes the result in.

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";

import { FIND_QUERY_LIMIT } from "@/renderer/shared/lib/find-query";
import { matchesShortcutLetter } from "@/renderer/shared/lib/shortcut-letter";
import { useImeEnterGuard } from "@/renderer/shared/lib/use-ime-enter-guard";
import { cn } from "@/renderer/shared/ui/cn";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Input } from "@/renderer/shared/ui/primitives/input";
import { Toolbar } from "@/renderer/shared/ui/primitives/toolbar";
import { Tooltip } from "@/renderer/shared/ui/primitives/tooltip";

/** A very common word is counted up to here and then reads "1,000+". */
const FIND_COUNT_LIMIT = 1_000;
/** Only a search that takes longer than this shows a spinner. */
const SPINNER_DELAY_MS = 300;

export interface FindResult {
  /** The current match, counted from 1. 0 when none is current. */
  position: number;
  total: number;
  /** Part of the content is not searched yet, so there may be more. */
  more?: boolean;
  searching?: boolean;
  /** A surface that searches every line can show positions beyond the usual cap. */
  exact?: boolean;
  skipped?: number;
}

export const NO_FIND_RESULT: FindResult = { position: 0, total: 0 };

const formatCount = (count: number) => count.toLocaleString("en-US");

/** "4 of 6", "6+" while more may follow, "1,000+", "No matches", and "No
 * matches so far" where the next step searches on. */
export function findCountLabel(query: string, { position, total, more, searching, exact }: FindResult): string {
  if (!query.trim()) return "";
  if (total === 0) return searching ? "" : more ? "No matches so far" : "No matches";
  const limit = exact ? Infinity : FIND_COUNT_LIMIT;
  const capped = total > limit;
  const count = `${formatCount(Math.min(total, limit))}${capped || more ? "+" : ""}`;
  return position > 0 && position <= limit ? `${formatCount(position)} of ${count}` : count;
}

type FindKeyEvent = Pick<
  globalThis.KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing"
>;

/** ⌘G is the next match and ⇧⌘G the one before. */
export function findStepShortcut(event: FindKeyEvent): 1 | -1 | null {
  if (event.isComposing || !event.metaKey || event.ctrlKey || event.altKey || !matchesShortcutLetter(event, "g")) return null;
  return event.shiftKey ? -1 : 1;
}

export interface FindBarProps {
  /** What is searched, "Find in chat". Names the field and its placeholder. */
  label: string;
  onQueryChange: (query: string) => void;
  result: FindResult;
  onStep: (direction: 1 | -1) => void;
  onClose: () => void;
  /** What the keys of Find and Close tab mean here: a person can change them. */
  keyAction: (event: globalThis.KeyboardEvent) => "find" | "close" | null;
  /** Changes on each ⌘F: the field takes focus with its text selected. */
  focusRequest: number;
  className?: string;
}

export function FindBar({ label, onQueryChange, result, onStep, onClose, keyAction, focusRequest, className }: FindBarProps) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  /** What the result is about: not yet what an input method is still writing. */
  const [searched, setSearched] = useState("");
  const ime = useImeEnterGuard();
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
    if ((event.target === input.current && ime.shouldIgnoreKeyDown(event)) || native.isComposing) return;
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
    const step = findStepShortcut(native) ??
      (plain && event.key === "Enter" && event.target === input.current ? (event.shiftKey ? -1 : 1) : null);
    const action = plain && !event.shiftKey && event.key === "Escape" ? "close" : keyAction(native);
    if (step) onStep(step);
    else if (action === "find") input.current?.select();
    else if (action === "close") onClose();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  // A click on an arrow or the count leaves the cursor in the field, where
  // Enter and Esc belong to this bar.
  const onMouseDown = (event: MouseEvent) => {
    if (event.target === input.current) return;
    event.preventDefault();
    input.current?.focus({ preventScroll: true });
  };

  const search = (text: string) => {
    setSearched(text);
    onQueryChange(text);
  };
  const count = findCountLabel(searched, result);
  const skipped = result.skipped ? `${formatCount(result.skipped)} ${result.skipped === 1 ? "file" : "files"} not searched` : "";
  const status = [count, skipped].filter(Boolean).join(", ");
  // Read out when the answer changes, not each time a growing chat adds to it.
  const [spoken, setSpoken] = useState({ about: "", words: "" });
  const about = slow ? "searching" : [result.position, result.total > 0 || count, searched, skipped].join();
  if ((slow || !searching) && about !== spoken.about) setSpoken({ about, words: slow ? "Searching" : status });
  const empty = result.total === 0 && !result.more;
  return (
    <Toolbar
      role="search"
      aria-label={label}
      aria-busy={searching}
      data-find-bar=""
      className={cn("w-95 max-w-full bg-bg2", className)}
      onKeyDown={onKeyDown}
      onMouseDown={onMouseDown}
    >
      <Tooltip label={skipped}>
        <span className="text-fg3 flex size-7 shrink-0 items-center justify-center" aria-hidden="true">
          {slow ? <ZerosSpinner size={14} /> : <Search className="size-3.5" />}
        </span>
      </Tooltip>
      <Input
        ref={input}
        aria-label={label}
        placeholder={label}
        appearance="bare"
        value={query}
        maxLength={FIND_QUERY_LIMIT}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          if (!ime.isComposing()) search(event.currentTarget.value);
        }}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={(event) => {
          ime.onCompositionEnd();
          search(event.currentTarget.value);
        }}
        onKeyUp={ime.onKeyUp}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        className={cn("-ml-2 flex-1", result.exact && "min-w-18", skipped && "pr-0")}
      />
      <Tooltip label={skipped}>
        <span aria-hidden="true" data-find-count="" className={cn(
          "text-fg3 px-1.5 text-xs leading-4.5 whitespace-nowrap tabular-nums",
          result.exact ? "min-w-0 truncate" : "shrink-0",
          skipped && "px-0.5",
        )}>
          {count}
          {skipped && <span className="ml-1 @max-[23rem]/find:hidden"> {skipped}</span>}
        </span>
      </Tooltip>
      <span role="status" className="sr-only">
        {spoken.words}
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
