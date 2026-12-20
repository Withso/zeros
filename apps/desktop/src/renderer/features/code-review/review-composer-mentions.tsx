import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { MentionPicker } from "@/renderer/features/agent/mention-picker";
import { MentionFileSearch } from "@/renderer/features/agent/mention-files-cache";
import {
  buildPathMentions,
  detectMentionTrigger,
  type MentionItem,
  type MentionTrigger,
} from "@/renderer/features/agent/mentions";
import type { SuggestionStatus } from "@/renderer/features/agent/composer-editor/suggestion";
import { Popover, PopoverAnchor, PopoverContent } from "@/renderer/shared/ui/primitives";
import { Surface } from "@/renderer/shared/ui/layout/surface";

/** Where a pick puts the path, and the caret after it. */
export function insertReviewMention(
  body: string,
  trigger: MentionTrigger,
  item: Pick<MentionItem, "token">,
): { body: string; caret: number } {
  const after = body.slice(trigger.end);
  const inserted = `${item.token}${/^\s/.test(after) ? "" : " "}`;
  return {
    body: body.slice(0, trigger.start) + inserted + after,
    caret: trigger.start + inserted.length,
  };
}

/** The agent composer's @ file list in a review box: typing @ at a word
 *  start lists the workspace's files and folders (Local and cloud, through
 *  the same search), and a pick inserts the path as inline code. */
export function useReviewMentions({
  cwd,
  active,
  body,
  textarea,
  setBody,
}: {
  cwd: string | null | undefined;
  active: boolean;
  body: string;
  textarea: RefObject<HTMLTextAreaElement | null>;
  setBody: (body: string) => void;
}) {
  const [, notify] = useReducer((value: number) => value + 1, 0);
  const search = useMemo(() => new MentionFileSearch(notify), []);
  const [caret, setCaret] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [highlight, setHighlight] = useState(0);
  const listId = useId();
  const found = cwd && active && caret !== null ? detectMentionTrigger(body, caret) : null;
  const trigger = found && found.start !== dismissed ? found : null;
  // Escape closes the list for this @ only; a new one opens it again.
  if (!found && dismissed !== null) setDismissed(null);
  const query = trigger?.query ?? null;
  useEffect(() => {
    if (!cwd || query === null) {
      search.clear();
      return;
    }
    search.search(cwd, query);
  }, [cwd, query, search]);
  useEffect(() => () => search.clear(), [search]);
  useEffect(() => setHighlight(0), [query]);
  const snapshot = cwd && query !== null ? search.snapshot(cwd, query) : null;
  const items = useMemo(
    () => (query !== null ? buildPathMentions(snapshot?.data ?? [], query, 8) : []),
    [snapshot?.data, query],
  );
  const status: SuggestionStatus =
    !snapshot || snapshot.data !== undefined ? "ready" : snapshot.error ? "error" : "loading";
  const open = trigger !== null;

  const track = useCallback((element: HTMLTextAreaElement) => {
    setCaret(element.selectionStart === element.selectionEnd ? element.selectionStart : null);
  }, []);
  const pick = useCallback(
    (item: MentionItem) => {
      if (!trigger) return;
      const next = insertReviewMention(body, trigger, item);
      setBody(next.body);
      setCaret(next.caret);
      requestAnimationFrame(() => {
        const element = textarea.current;
        if (!element) return;
        element.focus();
        element.setSelectionRange(next.caret, next.caret);
      });
    },
    [body, trigger, setBody, textarea],
  );
  /** True when the key belonged to the open list. */
  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!open || event.nativeEvent.isComposing) return false;
      if (event.key === "Escape") {
        setDismissed(trigger.start);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (!items.length) return false;
        const step = event.key === "ArrowDown" ? 1 : -1;
        setHighlight((index) => (index + step + items.length) % items.length);
      } else if ((event.key === "Enter" || event.key === "Tab") && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
        const item = items[Math.min(highlight, items.length - 1)];
        if (!item) return false;
        pick(item);
      } else return false;
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
    [open, trigger, items, highlight, pick],
  );

  const activeOption = open && items.length ? `${listId}-${Math.min(highlight, items.length - 1)}` : undefined;
  const textareaProps = {
    "aria-autocomplete": "list" as const,
    ...(open && items.length ? { "aria-controls": listId } : {}),
    ...(activeOption ? { "aria-activedescendant": activeOption } : {}),
  };
  const popover = (
    <Popover open={open} onOpenChange={(next) => { if (!next && trigger) setDismissed(trigger.start); }}>
      <PopoverAnchor aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-0" />
      {open && (
        <PopoverContent
          data-review-mentions=""
          aria-label="Mention files"
          side="bottom"
          align="start"
          size="lg"
          padding="none"
          sideOffset={6}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          // The review box owns Escape: it closes the list before the draft.
          onEscapeKeyDown={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            // Typing and clicking in the review box keep the list.
            const path = event.detail.originalEvent.composedPath();
            if (textarea.current && path.includes(textarea.current)) event.preventDefault();
          }}
        >
          <Surface kind="floating">
            <MentionPicker
              items={items}
              status={status}
              query={query ?? ""}
              highlightIndex={Math.min(highlight, Math.max(items.length - 1, 0))}
              onHover={setHighlight}
              onPick={pick}
              listId={listId}
            />
          </Surface>
        </PopoverContent>
      )}
    </Popover>
  );
  return { open, track, onKeyDown, textareaProps, popover };
}
