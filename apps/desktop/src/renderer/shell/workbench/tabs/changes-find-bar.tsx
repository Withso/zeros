import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import type { CodeViewItem, CodeViewScrollTarget, FileContents } from "@pierre/diffs";
import { collectFindText, findMatches } from "@/renderer/features/agent/find/find-text";
import { rowPoint } from "@/renderer/features/code-review/use-diff-selection";
import { navigationShortcutBlocked } from "@/renderer/shared/lib/navigation-shortcuts";
import { FindBar, findStepShortcut, NO_FIND_RESULT } from "@/renderer/shared/ui/find-bar";
import { createFindHighlights } from "@/renderer/shared/ui/find-highlights";
import { findBarKey } from "@/renderer/state/find-bar-key";
import { useShortcut } from "@/renderer/state/shortcuts";
import { ChangesFind, type ChangesFindSource, type ChangesHit } from "./changes-find";

interface FindView {
  getInstance(): {
    getRenderedItems(): readonly { id: string; element: HTMLElement; item: CodeViewItem<unknown> }[];
    scrollTo(target: CodeViewScrollTarget): void;
  } | undefined;
}

interface Props extends ChangesFindSource {
  active: boolean;
  scroller: HTMLElement | null;
  view: RefObject<FindView | null>;
  redraw: MutableRefObject<((contextChanged: boolean) => void) | null>;
  shows(file: FileContents): string;
  openFile(path: string): void;
  onCloseAt?(hit: ChangesHit | undefined): void;
}

function paint(find: ChangesFind, view: FindView, shows: Props["shows"], highlights: ReturnType<typeof createFindHighlights>) {
  const { query, current } = find;
  const matches: StaticRange[] = [];
  const active: StaticRange[] = [];
  if (query) {
    for (const { id, element, item } of view.getInstance()?.getRenderedItems() ?? []) {
      const root = element.shadowRoot;
      if (!root || item.collapsed || (item.type === "file" && shows(item.file) !== "lines")) continue;
      for (const row of root.querySelectorAll<HTMLElement>("[data-line]")) {
        const { side, line } = rowPoint(row);
        const here = current?.id === id && (current.side === side ? current.line === line : current.otherLine === line);
        if (!query.words.every(word => word.test(row.textContent ?? ""))) continue;
        const ranges = findMatches(collectFindText(row), query);
        ranges.forEach((range, index) => {
          if (here && current.occurrence === index) active.push(range);
          else matches.push(range);
        });
      }
    }
  }
  highlights.paint(matches, active);
  return active[0];
}

function bounds(match: StaticRange) {
  const range = new Range();
  range.setStart(match.startContainer, match.startOffset);
  range.setEnd(match.endContainer, match.endOffset);
  return range.getBoundingClientRect();
}

export function ChangesFindBar(props: Props) {
  const { active, scroller, view, redraw, files, cwd, refreshKey, layout, queryForFile } = props;
  const [request, setRequest] = useState(0);
  const [result, setResult] = useState(NO_FIND_RESULT);
  const find = useRef<ChangesFind | null>(null);
  const back = useRef<Element | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  if (!active && request) setRequest(0);
  const open = active && request > 0 && !!scroller;

  const owns = useCallback((event: KeyboardEvent) => {
    const target = event.target;
    if (!scroller || !(target instanceof Element) || navigationShortcutBlocked(event) ||
      scroller.closest('[inert], [aria-hidden="true"]') || target.closest(".cm-editor, .xterm, [data-find-bar]")) return false;
    const surface = scroller.closest("[data-changes-surface]") ?? scroller.parentElement;
    return !!surface?.contains(target) || !!target.closest('[data-testid="changes-toolbar"], [data-workbench-tab][aria-selected="true"]');
  }, [scroller]);

  useShortcut("find", () => {
    if (!open) {
      back.current = document.activeElement;
      setResult(NO_FIND_RESULT);
    }
    setRequest(previous => previous + 1);
  }, { enabled: active, capture: true, when: owns });

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      const step = findStepShortcut(event);
      if (!step || !owns(event)) return;
      event.preventDefault();
      event.stopPropagation();
      find.current?.step(step);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, owns]);

  useLayoutEffect(() => {
    if (!open) return;
    const highlights = createFindHighlights();
    let pending: ChangesHit | undefined;
    let nextFrame = 0;
    let attempts = 0;
    const schedule = () => {
      if (!nextFrame) nextFrame = requestAnimationFrame(draw);
    };
    const cancel = () => { pending = undefined; };
    const draw = () => {
      nextFrame = 0;
      if (!view.current) return;
      const match = paint(search, view.current, latest.current.shows, highlights);
      if (!pending || ++attempts > 12) return;
      const viewport = scroller.getBoundingClientRect();
      if (!match) {
        if (attempts === 1 || attempts === 4) {
          view.current.getInstance()?.scrollTo({
            type: "line", id: pending.id, lineNumber: pending.line, side: pending.side, align: "center", behavior: "instant",
          });
        }
        schedule();
        return;
      }
      // A single wrapped line can be taller than the pane. Use the letters'
      // rectangle after the virtualizer positions the line and its sticky header.
      const rect = bounds(match);
      if (rect.top < viewport.top + 40 || rect.bottom > viewport.bottom - 8) {
        scroller.scrollTop += rect.top + rect.height / 2 - (viewport.top + viewport.height / 2);
        schedule();
      } else if (attempts < 3) schedule();
      else cancel();
    };
    const search = new ChangesFind(latest.current, answer => {
      if (!answer.position) cancel();
      setResult(answer);
      schedule();
    }, hit => {
      pending = hit;
      attempts = 0;
      latest.current.openFile(hit.id);
      schedule();
    });
    find.current = search;
    redraw.current = contextChanged => {
      if (contextChanged) search.update(latest.current);
      schedule();
    };
    scroller.addEventListener("wheel", cancel);
    scroller.addEventListener("pointerdown", cancel);
    return () => {
      scroller.removeEventListener("wheel", cancel);
      scroller.removeEventListener("pointerdown", cancel);
      cancelAnimationFrame(nextFrame);
      redraw.current = null;
      search.dispose();
      find.current = null;
      highlights.clear();
    };
  }, [open, view, scroller, redraw]);

  useLayoutEffect(() => {
    find.current?.update(latest.current);
  }, [files, cwd, refreshKey, layout, queryForFile]);

  if (!open) return null;
  return (
    <div ref={frame} className="@container/find flex shrink-0 px-3 pt-2 pb-4">
      <FindBar
        className="w-full @max-[15rem]/find:[&>[data-find-count]]:hidden"
        label="Find in Changes"
        onQueryChange={text => find.current?.find(text)}
        result={result}
        onStep={direction => find.current?.step(direction)}
        keyAction={findBarKey}
        focusRequest={request}
        onClose={() => {
          scroller.scrollTop -= frame.current?.offsetHeight ?? 0;
          setRequest(0);
          setResult(NO_FIND_RESULT);
          const hit = find.current?.current;
          props.onCloseAt?.(hit);
          const target = hit && props.onCloseAt && !(back.current instanceof HTMLInputElement)
            ? frame.current?.parentElement : back.current;
          if (target instanceof HTMLElement && target.isConnected) target.focus({ preventScroll: true });
        }}
      />
    </div>
  );
}
