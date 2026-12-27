// ──────────────────────────────────────────────────────────
// ShortcutsPalette — the ⌥⌘/ glass shortcuts menu
// ──────────────────────────────────────────────────────────
//
// A frosted command surface: a full-width search box at the top and every
// shortcut below it, with an accessibility-only title. Opened with ⌥⌘/ (see
// use-shortcuts-hotkey.ts); dismissed by Escape, click-away, or ⌥⌘/ again.
//
// Two modes:
//   • Browse (no query) — horizontal category pills (no border, bg fill + fg1
//     when active); the active tab's shortcuts are listed below (the tab is the
//     category label, so rows carry no tag). In the Mac app a last tab lists
//     what the person changed, and Reset all takes it back.
//   • Search (query typed) — tabs hide; every matching shortcut is listed flat,
//     each row tagged with its category.
//     Pressing a ⌘ or ⌃ chord in the box records it as the query (see
//     shortcut-chord.ts); a chord query matches exactly instead of fuzzily.
//
// In the Mac app a row's keys are changed right here (use-shortcut-editor.ts):
// click a row or press ↵ and it waits for new keys. While it waits it has the
// keyboard, and Escape or a click beside the list ends only that. Elsewhere
// the rows are view-only and none ever looks lit.
//
// The shared dialog owns focus, dismissal and the 50% modal scrim.
// The command surface retains its translucent panel and backdrop blur.
// ──────────────────────────────────────────────────────────

import * as React from "react";
import { defaultFilter } from "cmdk";
import {
  PaletteDialog,
  PaletteCommand,
  PaletteCategoryButton,
} from "../shared/ui/primitives/palette-dialog";

import {
  CommandEmpty,
  CommandInput,
  CommandList,
} from "@/renderer/shared/ui/primitives/command";
import { cn } from "@/renderer/shared/ui/cn";

import { sameShortcutKeys, type ShortcutState, type ShortcutStates } from "../../../shared/shortcut-changes";
import type { ShortcutKeys } from "../../../shared/shortcut-keys";
import { SHORTCUT_CATEGORIES, shortcutSearchValue, type ShortcutCategory, type ShortcutDef } from "../../../shared/shortcut-table";
import { useInternalFeatureActive } from "../features/settings/internal-features";
import { shortcutsCanChange } from "../state/shortcuts";
import { isShortcutChanged, keysTexts } from "./shortcut-check";
import {
  isShortcutChordQuery,
  matchesShortcutChord,
  registerShortcutChordRecorder,
} from "./shortcut-chord";
import { useSendKeyRows } from "./send-key-rows";
import { ShortcutAction, ShortcutMessage, ShortcutRow } from "./shortcut-row";
import { useShortcutEditor } from "./use-shortcut-editor";

export interface ShortcutsPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ShortcutsPalette({ open, onOpenChange }: ShortcutsPaletteProps) {
  // Ends a change that waits for keys; true when there was one.
  const stopChange = React.useRef<() => boolean>(() => false);
  React.useEffect(() => {
    if (!open) stopChange.current();
  }, [open]);
  return (
    <PaletteDialog
      open={open}
      onOpenChange={onOpenChange}
      onPointerDownOutside={(event) => {
        if (!stopChange.current()) return;
        event.preventDefault();
        // The click itself would take the keyboard away from the search field.
        event.detail.originalEvent.preventDefault();
      }}
      title="Keyboard shortcuts"
      description="Search, browse and change every keyboard shortcut."
    >
      <ShortcutsList stopChange={stopChange} />
    </PaletteDialog>
  );
}

interface Row {
  shortcut: ShortcutDef;
  category: ShortcutCategory;
  slots: ShortcutState[];
  words: string[];
}

const CHANGED = "changed";

function allRows(states: ShortcutStates, newDesignTab: boolean): Row[] {
  const all = [...states.values()];
  return SHORTCUT_CATEGORIES.flatMap((category) => category.shortcuts.map((shortcut) => {
    const slots = all.filter(({ row }) => row === shortcut);
    return { shortcut, category, slots, words: keysTexts(slots, states, newDesignTab) };
  }));
}

/** Every shortcut that matches, flat: keys exactly, words loosely and the best first. `pressed` are keys the query stands for. */
function findRows(rows: Row[], query: string, pressed: ShortcutKeys | null): Row[] {
  const keysOf = ({ slots }: Row) => slots.flatMap(({ now }) => (now ? [now.keys] : []));
  if (isShortcutChordQuery(query)) {
    const answers = (slot: ShortcutState) => !!slot.now && pressed?.keys === query && sameShortcutKeys(pressed, slot, slot.now);
    return rows.filter((row) => matchesShortcutChord(keysOf(row), query) || row.slots.some(answers));
  }
  return rows
    .map((row) => ({ row, score: defaultFilter(shortcutSearchValue(row.shortcut, row.category, keysOf(row)), query) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ row }) => row);
}

/** The dialog's content, so every opening starts with a clear search and the first tab. */
function ShortcutsList({ stopChange }: { stopChange: React.MutableRefObject<() => boolean> }) {
  const searchRef = React.useRef<HTMLInputElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const [query, setQuery] = React.useState("");
  const [pressed, setPressed] = React.useState<ShortcutKeys | null>(null);
  const [tab, setTab] = React.useState(SHORTCUT_CATEGORIES[0].id);
  const editor = useShortcutEditor({ onStop: () => searchRef.current?.focus({ preventScroll: true }) });
  const { states, damaged, wait, note, undo } = editor;
  const canChange = shortcutsCanChange();
  const searching = query.trim().length > 0;

  React.useEffect(() => registerShortcutChordRecorder((keys) => {
    setPressed(keys);
    setQuery(keys.keys);
  }), []);
  React.useEffect(() => {
    stopChange.current = editor.stop;
  }, [stopChange, editor.stop]);

  // cmdk lights the first row by itself when the rows change. That is right for
  // a search, where ↵ should work at once. While browsing nothing is lit until
  // the person points or presses an arrow, and a refused row needs a new value
  // or cmdk goes on believing in it.
  const [lit, setLit] = React.useState<string | null>(null);
  const [refused, refuse] = React.useReducer((count: number) => count + 1, 0);
  const moved = React.useRef(false);
  const markMoved = () => { moved.current = true; };
  const rest = () => {
    moved.current = false;
    setLit(null);
  };

  const newDesignTab = useInternalFeatureActive("newDesignTab");
  const all = useSendKeyRows(React.useMemo(() => allRows(states, newDesignTab), [states, newDesignTab]));
  const changed = all.filter(({ slots }) => slots.some(isShortcutChanged));
  const tabs = [...SHORTCUT_CATEGORIES, ...(canChange ? [{ id: CHANGED, label: changed.length ? `Changed ${changed.length}` : "Changed" }] : [])];
  // A search keeps its rows until it is changed: a row that was found by its keys stays when it gets others.
  const found = React.useMemo(() => findRows(all, query, pressed).map(({ shortcut }) => shortcut.id), [query, pressed]); // eslint-disable-line react-hooks/exhaustive-deps
  const rows = searching
    ? found.map((id) => all.find(({ shortcut }) => shortcut.id === id)!)
    : tab === CHANGED ? changed : all.filter(({ category }) => category.id === tab);

  // Under Changed a row leaves once it is standard again, and the next one takes its place: cmdk would light the first.
  const place = React.useRef(0);
  React.useLayoutEffect(() => {
    const index = rows.findIndex(({ shortcut }) => shortcut.id === lit);
    if (index >= 0) place.current = index;
    else if (lit && !searching) {
      moved.current = false;
      setLit(rows[Math.min(place.current, rows.length - 1)]?.shortcut.id ?? null);
    }
  }, [rows, lit, searching]);

  // New results are in a new order, and cmdk scrolls to where the lit row was in the old one.
  const onFirst = !lit || lit === rows[0]?.shortcut.id;
  React.useLayoutEffect(() => {
    if (onFirst && listRef.current) listRef.current.scrollTop = 0;
  }, [query, tab, onFirst]);

  return (
    <PaletteCommand
      shouldFilter={false}
      disablePointerSelection={!!wait}
      value={lit ?? `none ${refused}`}
      onValueChange={(value) => {
        if (moved.current || searching) setLit(value);
        else refuse();
      }}
      onPointerMoveCapture={markMoved}
      onKeyDownCapture={(event) => {
        markMoved();
        // From a tab or Reset all the arrow keys go back to the rows, and ↵ with them.
        if (!wait && (event.key === "ArrowUp" || event.key === "ArrowDown")) searchRef.current?.focus({ preventScroll: true });
        // ↵ that chose Replace, still held, would start a change on the row.
        if (event.repeat && event.key === "Enter") event.preventDefault();
      }}
      onClickCapture={(event) => {
        markMoved();
        // The second half of a double-click can hit a row or a button that has only just moved there.
        if (event.detail > 1) return event.stopPropagation();
        if (event.target instanceof Element && !event.target.closest("[data-shortcut-waiting]")) editor.stop();
      }}
    >
      <CommandInput
        data-shortcut-chord-input=""
        ref={searchRef}
        autoFocus
        showSearchIcon={false}
        value={query}
        onValueChange={(next) => {
          setQuery(next);
          if (!next.trim()) rest();
        }}
        aria-label="Search shortcuts"
        placeholder="Search shortcuts…"
        // A row that waits has the keyboard.
        className={cn("h-12 text-sm", wait && "opacity-50")}
      />

      {/* Category tabs — hidden while searching (results span every
                category and carry their own tag instead). */}
      {!searching && (
        <div className="flex shrink-0 flex-wrap items-center gap-1 px-2 py-2">
          {tabs.map(({ id, label }) => {
            const active = id === tab;
            return (
              <PaletteCategoryButton
                key={id}
                searchRef={searchRef}
                type="button"
                variant="ghost"
                aria-pressed={active}
                onClick={() => {
                  setTab(id);
                  rest();
                }}
                // Rounded category pills: h-7, no border, fill + fg1 when
                // active or hovered. The fill is the TRANSLUCENT
                // --selected-glass semantic token (semantic-tokens.css)
                // so the pill stays glassy on the frosted panel.
                className={cn(
                  "flex h-7 shrink-0 cursor-pointer items-center rounded-full border-0 px-2.5 text-xs font-medium transition-colors select-none hover:bg-[var(--selected-glass)] hover:text-fg1",
                  active
                    ? "text-fg1 bg-[var(--selected-glass)]"
                    : "text-fg2 hover:text-fg1 hover:bg-[var(--selected-glass)]",
                )}
              >
                {label}
              </PaletteCategoryButton>
            );
          })}
          {canChange && (
            <ShortcutAction
              variant="secondary"
              className="ml-auto"
              disabled={!changed.length}
              onClick={() => editor.resetAll(changed.length)}
            >
              Reset all
            </ShortcutAction>
          )}
        </div>
      )}

      {damaged && !searching && (
        <ShortcutMessage role="alert" tone="warning" text="Your shortcuts couldn't be read. The standard ones are on." className="shrink-0 px-3 pb-1">
          <ShortcutAction onClick={() => void editor.tryAgain()}>Try again</ShortcutAction>
          <ShortcutAction onClick={() => void editor.startOver()}>Start over</ShortcutAction>
        </ShortcutMessage>
      )}

      <CommandList ref={listRef} className="max-h-none min-h-0 flex-1 p-1">
        <CommandEmpty>
          {!searching ? "Nothing changed yet." : isShortcutChordQuery(query) ? `Nothing uses ${query.trim()}.` : "No shortcuts found."}
        </CommandEmpty>
        {rows.map(({ shortcut, category, slots, words }) => (
          <ShortcutRow
            key={shortcut.id}
            slots={slots}
            words={words}
            tag={searching || tab === CHANGED ? category.label : undefined}
            lit={lit === shortcut.id}
            canChange={canChange}
            editor={editor}
          />
        ))}
      </CommandList>
      {note && (
        <ShortcutMessage tone={note.tone} text={note.text} className="border-fg1/15 shrink-0 border-t px-3 py-0.5">
          {note.undo && <ShortcutAction onClick={() => undo(note.undo!)}>Undo</ShortcutAction>}
          {note.settings && <ShortcutAction onClick={() => void editor.openSettings()}>Open System Settings</ShortcutAction>}
        </ShortcutMessage>
      )}
      <span role="status" className="sr-only">{editor.said}</span>
    </PaletteCommand>
  );
}
