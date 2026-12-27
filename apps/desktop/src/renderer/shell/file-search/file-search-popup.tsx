import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  CaseSensitive,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleAlert,
  CornerDownLeft,
  History,
  Regex,
  WholeWord,
} from "lucide-react";
import type { FileSearchHit } from "@zeros/protocol/file-search";

import { isLatinLetter, shortcutAnswers } from "../../../../shared/shortcut-keys";
import { pressOf, readKeysFirst } from "../../state/shortcuts";
import { readLayoutKeys } from "../../shared/lib/shortcut-letter";
import { useDelayedPending } from "../../shared/lib/use-delayed-pending";
import { useImeEnterGuard } from "../../shared/lib/use-ime-enter-guard";
import { cn } from "../../shared/ui/cn";
import { ZerosSpinner } from "../../shared/ui/loading/zeros-spinner";
import { Button, IconButton, Input, Tooltip } from "../../shared/ui/primitives";
import { TruncateStart } from "../../shared/ui/primitives/truncate-start";
import { addRecentSearch, clearRecentSearches, fileSearchView, keepFileSearchView, useRecentSearches } from "./file-search-memory";
import {
  countLabel,
  lineId,
  noMatchesLabel,
  sameQuery,
  searchRows,
  selectedIndex,
  stepFile,
  stepRow,
  type FileSearchQuery,
  type FileSearchRow,
  type FoundFile,
} from "./file-search-model";
import { FileSearchResults } from "./file-search-results";
import type { TextSearchObstacle } from "./text-search-obstacle";
import { useCloudSearchObstacle } from "./use-cloud-search-obstacle";
import { useFileSearch } from "./use-file-search";

const OPTIONS = [
  { id: "matchCase", label: "Match case", letter: "C", Icon: CaseSensitive },
  { id: "wholeWord", label: "Whole word", letter: "W", Icon: WholeWord },
  { id: "regex", label: "Regular expression", letter: "R", Icon: Regex },
] as const;
/** While the popup is open these come before any other command's keys. */
const optionKeys = (letter: string) => `⌥⌘${letter}`;
const NONE_FOLDED: ReadonlySet<string> = new Set();
const NO_FILES: readonly FoundFile[] = [];

function Message({ title, detail, pending, action }: TextSearchObstacle) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 pb-8 text-center">
      <span className="text-fg1 flex items-center gap-2 text-sm">
        {pending && <span aria-hidden="true" className="flex"><ZerosSpinner size={14} /></span>}
        {title}
      </span>
      {detail && <span className="text-fg2 max-w-100 text-xs text-pretty">{detail}</span>}
      {action && <Button variant={action.variant} className="mt-2" onClick={action.run}>{action.label}</Button>}
    </div>
  );
}

interface RecentSearchesProps {
  id: string;
  recents: readonly FileSearchQuery[];
  selected: number;
  onSelect: (index: number) => void;
  onChoose: (query: FileSearchQuery) => void;
}

function RecentSearches({ id, recents, selected, onSelect, onChoose }: RecentSearchesProps) {
  return (
    <div id={id} role="listbox" aria-label="Recent searches" className="min-h-0 flex-1 overflow-y-auto px-1 pb-1">
      {recents.map((recent, index) => (
        <div
          key={recent.text}
          id={`${id}-${index}`}
          role="option"
          aria-selected={index === selected}
          className={cn("flex h-9 items-center gap-2.5 rounded-md px-2.5", index === selected && "bg-fg1/8")}
          onPointerMove={() => onSelect(index)}
          onClick={() => onChoose(recent)}
        >
          <History aria-hidden="true" className="text-fg2 size-4 shrink-0" />
          <span className="text-fg1 min-w-0 flex-1 truncate font-mono text-xs">{recent.text}</span>
          {OPTIONS.filter((option) => recent[option.id]).map(({ id: option, label, Icon }) => (
            <Icon key={option} role="img" aria-label={label} className={cn("size-4 shrink-0", index === selected ? "text-fg2" : "text-fg3")} />
          ))}
        </div>
      ))}
    </div>
  );
}

/** The keys of the options and of folding, on whichever keyboard layout. */
function usePopupKeys(run: (keys: string) => void) {
  const latest = useRef(run);
  useLayoutEffect(() => { latest.current = run; });
  useEffect(() => {
    let layout: Awaited<ReturnType<typeof readLayoutKeys>>;
    void readLayoutKeys().then((keys) => { layout = keys; });
    const all = [...OPTIONS.map(({ letter }) => letter), "[", "]"].map(optionKeys);
    return readKeysFirst((event) => {
      if (event.type !== "keydown") return false;
      // Option turns C into ç: then the layout says which letter it is, else its place.
      const letter = isLatinLetter(event.key) ? event.key : layout?.get(event.code) ?? event.code.replace(/^Key/, "");
      const press = pressOf(event, letter), keys = all.find((candidate) => shortcutAnswers({ keys: candidate }, press) === "yes");
      if (keys) latest.current(keys);
      return !!keys;
    });
  }, []);
}

interface FileSearchPopupProps {
  folder: string;
  /** Starts with these words in place of the last search. */
  words?: string;
  obstacle: TextSearchObstacle | null;
  onOpen: (path: string, hit: FileSearchHit) => void;
}

export function FileSearchPopup({ folder, words, obstacle, onOpen }: FileSearchPopupProps) {
  const [kept] = useState(() => {
    const view = fileSearchView(folder);
    return !words || words === view.text ? view : { ...view, text: words, options: { ...view.options, regex: false }, folded: NONE_FOLDED, selected: null };
  });
  const [text, setText] = useState(kept.text);
  const [options, setOptions] = useState(kept.options);
  const [folded, setFolded] = useState(kept.folded);
  const [selection, setSelection] = useState(kept.selected);
  const [recent, setRecent] = useState(0);
  const query: FileSearchQuery = { text, ...options };
  const cloud = useCloudSearchObstacle(folder);
  const away = obstacle ?? cloud.away;
  const { found, problem, running, runNow } = useFileSearch(folder, query, kept.found, !away);
  const recents = useRecentSearches(folder);
  const slow = useDelayedPending(running);
  const field = useRef<HTMLInputElement>(null);
  const ime = useImeEnterGuard();
  const listId = useId();

  const blank = !text.trim();
  const files = found?.files ?? NO_FILES;
  const rows = useMemo(() => (found ? searchRows(found, folded) : []), [found, folded]);
  // What was found stays when the machine falls asleep.
  const blocked = obstacle ?? (files.length && !cloud.away?.denied ? null : cloud.away) ?? (problem?.outdated ? cloud.outdated ?? null : null);
  const behind = !!found && !sameQuery(found.query, query);
  // Nothing can be opened from the results of the pattern before.
  const unreadable = behind && !!problem?.message;
  const selected = unreadable ? -1 : selectedIndex(rows, selection);
  const row = rows[selected] as FileSearchRow | undefined;
  const allFolded = files.length > 0 && files.every(({ path }) => folded.has(path));
  const count = !files.length ? "No matches so far"
    : found?.limited ? `Stopped at ${countLabel(files)}`
    : slow && !behind ? `${countLabel(files)} so far` : countLabel(files);
  const status = problem ? problem.message ?? `The search stopped early. ${files.length ? countLabel(files) : "No matches"} so far.` : count;
  const none = !blank && !problem && found && !rows.length ? noMatchesLabel(found.query) : null;

  useLayoutEffect(() => {
    field.current?.focus({ preventScroll: true });
    field.current?.select();
  }, []);
  useLayoutEffect(() => {
    // A button that had the keyboard is gone.
    if (document.activeElement === document.body) field.current?.focus({ preventScroll: true });
  });
  useEffect(() => {
    keepFileSearchView(folder, { text, options, folded, selected: selection, found });
  }, [folder, text, options, folded, selection, found]);

  const change = (next: Partial<FileSearchQuery>) => {
    const { text: nextText = text, ...nextOptions } = next;
    setText(nextText);
    setOptions({ ...options, ...nextOptions });
    setFolded(NONE_FOLDED);
    setSelection(null);
    setRecent(0);
  };
  const firstLine = ({ path, hits }: FoundFile) => lineId(path, hits[0]!);
  const open = (target: FileSearchRow) => {
    // The rows can still be those of the words before.
    addRecentSearch(folder, found?.query ?? query);
    onOpen(target.file.path, target.kind === "line" ? target.hit : target.file.hits[0]!);
  };
  const fold = (target: FileSearchRow, on: boolean) => {
    const next = new Set(folded), { path } = target.file;
    if (on) next.add(path); else next.delete(path);
    setFolded(next);
    // The selection stays with the file.
    if (row?.file.path === path) setSelection(on ? path : firstLine(target.file));
  };
  const searchRecent = (chosen: FileSearchQuery | undefined) => {
    if (!chosen) return;
    const { text: chosenText, ...chosenOptions } = chosen;
    change({ text: chosenText, ...chosenOptions });
    runNow();
    field.current?.focus();
  };

  usePopupKeys((keys) => {
    const option = OPTIONS.find(({ letter }) => optionKeys(letter) === keys);
    if (option) change({ [option.id]: !options[option.id] });
    else if (row) fold(row, keys === optionKeys("["));
  });
  const onKeyDown = (event: KeyboardEvent) => {
    if (ime.shouldIgnoreKeyDown(event) || event.altKey || event.shiftKey) return;
    const byFile = event.metaKey || event.ctrlKey;
    const direction = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : null;
    if (event.key === "Enter" && !byFile && event.target === field.current) {
      event.preventDefault();
      // Held, it would open what the first press only looked for.
      if (blocked || event.repeat) return;
      if (blank) searchRecent(recents[recent]);
      // The rows are still those of the words before.
      else if (row && !behind) open(row);
      else if (!problem?.message) runNow();
    } else if (direction) {
      event.preventDefault();
      if (blank) setRecent(Math.min(Math.max(0, recent + direction), Math.max(0, recents.length - 1)));
      else if (row) setSelection(rows[(byFile ? stepFile : stepRow)(rows, selected, direction)]!.id);
    }
  };

  const message = blocked ?? (none ? { title: none, detail: "Files that Git ignores, that hold secrets or that are over 2 MB aren’t searched." }
    : blank && !recents.length ? { title: "Type a word to find every line that holds it." } : null);
  const listed = !message && (blank ? recents.length > 0 : files.length > 0);
  const path = !row || blank || message ? "" : row.kind === "line" ? row.id : row.file.path;

  return (
    <div role="search" className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}
      // The keyboard stays in the field, wherever a click lands.
      onMouseDown={(event) => { if (event.target !== field.current) event.preventDefault(); }}>
      <div className="border-fg1/15 flex h-12 shrink-0 items-center gap-0.5 border-b pr-3 pl-2.5">
        <Input
          ref={field}
          appearance="bare"
          role="combobox"
          aria-label="Search text in files"
          aria-haspopup={blank ? "listbox" : "tree"}
          aria-expanded={listed}
          aria-controls={listed ? listId : undefined}
          aria-activedescendant={listed && (blank || row) ? `${listId}-${blank ? recent : selected}` : undefined}
          aria-autocomplete="list"
          autoComplete="off"
          spellCheck={false}
          maxLength={1_000}
          placeholder="Search text in files…"
          value={text}
          onChange={(event) => change({ text: event.target.value })}
          onKeyUp={ime.onKeyUp}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          className="h-full flex-1 text-sm"
        />
        <div role="group" aria-label="Search options" className="flex items-center gap-0.5">
          {OPTIONS.map(({ id, label, letter, Icon }) => (
            <Tooltip key={id} label={label} shortcut={optionKeys(letter)}>
              <IconButton size="dense" label={label} aria-pressed={options[id]} onClick={() => change({ [id]: !options[id] })}>
                <Icon />
              </IconButton>
            </Tooltip>
          ))}
        </div>
      </div>
      <span role="status" className="sr-only">
        {blocked ? blocked.title : running ? "" : problem ? status : none ?? (files.length ? count : "")}
      </span>
      {message ? <Message {...message} /> : blank ? (
        <>
          <div className="flex h-9 shrink-0 items-center px-4 pt-1">
            <span className="text-fg3 text-3xxs font-medium">Recent searches</span>
            <Button variant="ghost" size="compact" className="text-fg2 -mr-1.5 ml-auto" onClick={() => {
              clearRecentSearches(folder);
              field.current?.focus();
            }}>Clear</Button>
          </div>
          <RecentSearches id={listId} recents={recents} selected={recent} onSelect={setRecent} onChoose={searchRecent} />
        </>
      ) : (
        <>
          <div className={cn("flex h-9 shrink-0 items-center gap-2 pt-1 pr-3 pl-4 text-xs", problem ? "text-red-text" : "text-fg2")}>
            {problem ? <CircleAlert aria-hidden="true" className="size-3.5 shrink-0" /> : slow && <ZerosSpinner size={14} label="Searching" />}
            <span className="truncate tabular-nums">{found || slow || problem ? status : ""}</span>
            {problem && !problem.message && <Button variant="ghost" size="compact" className="text-fg2" onClick={runNow}>Try again</Button>}
            {files.length > 0 && !unreadable && (
              <Tooltip label={allFolded ? "Unfold all files" : "Fold all files"}>
                <IconButton size="dense" label={allFolded ? "Unfold all files" : "Fold all files"} className="ml-auto"
                  onClick={() => {
                    setFolded(allFolded ? NONE_FOLDED : new Set(files.map((file) => file.path)));
                    if (row) setSelection(allFolded ? firstLine(row.file) : row.file.path);
                  }}>
                  {allFolded ? <ChevronsUpDown /> : <ChevronsDownUp />}
                </IconButton>
              </Tooltip>
            )}
          </div>
          {rows.length > 0 && (
            <FileSearchResults
              // Another search starts at its top.
              key={JSON.stringify(found?.query)}
              id={listId}
              rows={rows}
              selected={selected}
              dimmed={unreadable}
              end={found?.limited ? `The rest isn’t shown. Type more${options.matchCase ? "" : ", or turn on Match case,"} to see fewer.` : undefined}
              onSelect={(index) => setSelection(rows[index]!.id)}
              onOpen={open}
              onToggle={(target) => fold(target, !folded.has(target.file.path))}
            />
          )}
        </>
      )}
      <div aria-hidden="true" className="border-fg1/15 text-3xxs text-fg2 mt-auto flex h-8 shrink-0 items-center gap-3 border-t px-3">
        <TruncateStart className="flex-1 pl-1">{path}</TruncateStart>
        {listed && (
          <>
            <span className="flex shrink-0 items-center gap-1"><ArrowUp className="size-3" /><ArrowDown className="size-3" />Navigate</span>
            <span className="flex shrink-0 items-center gap-1"><CornerDownLeft className="size-3" />{blank ? "Search" : "Open"}</span>
          </>
        )}
        <span className="shrink-0">esc Close</span>
      </div>
    </div>
  );
}
