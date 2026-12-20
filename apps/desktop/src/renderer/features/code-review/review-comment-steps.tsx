import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { Button, ButtonShortcut, Toolbar } from "@/renderer/shared/ui/primitives";
import { handleShortcutLetter } from "@/renderer/shared/lib/shortcut-letter";
import {
  splitReviewStepTargets,
  type ReviewStepFile,
  type ReviewStepObservation,
  type ReviewStepSplit,
  type ReviewStepTarget,
} from "./review-comment-stepper";

export const PREVIOUS_COMMENT_SHORTCUT = "⌥⌘K";
export const NEXT_COMMENT_SHORTCUT = "⌥⌘J";
const EMPTY: ReviewStepSplit = { above: [], below: [] };

/** Measures what the scroller draws now: laid-out discussions, file headers
 *  and, inside each file's shadow root, the numbered rows on screen. */
function observe(
  scroller: HTMLElement,
  fileIndex: ReadonlyMap<string, number>,
): ReviewStepObservation {
  const box = scroller.getBoundingClientRect();
  const viewport = { top: box.top, bottom: box.bottom };
  const threads = new Map<string, { top: number; bottom: number }>();
  for (const element of scroller.querySelectorAll<HTMLElement>("[data-review-thread]")) {
    const rect = element.getBoundingClientRect();
    // A slot outside Pierre's render window is kept but not laid out.
    if (!rect.height || !element.dataset.reviewThread) continue;
    threads.set(element.dataset.reviewThread, { top: rect.top, bottom: rect.bottom });
  }
  const files = new Map<number, ReviewStepFile>();
  for (const header of scroller.querySelectorAll<HTMLElement>('[data-testid="changes-diff-header"]')) {
    const index = header.dataset.filePath ? fileIndex.get(header.dataset.filePath) : undefined;
    const rect = header.getBoundingClientRect();
    if (index === undefined || !rect.height) continue;
    const lines: ReviewStepFile["lines"] = {};
    const rows = header.closest("diffs-container")?.shadowRoot?.querySelectorAll<HTMLElement>("[data-line]") ?? [];
    for (const row of rows) {
      const line = Number(row.dataset.line);
      if (!Number.isSafeInteger(line) || line < 1) continue;
      const at = row.getBoundingClientRect();
      if (!at.height || at.bottom <= viewport.top || at.top >= viewport.bottom) continue;
      const side = row.dataset.lineType === "change-deletion" ? "old" : "new";
      const range = lines[side];
      lines[side] = range ? { min: Math.min(range.min, line), max: Math.max(range.max, line) } : { min: line, max: line };
    }
    files.set(index, { headerTop: rect.top, lines });
  }
  return { viewport, threads, files };
}

/** Counts and steps through the open discussions above and below the
 *  Changes viewport. Listens only while `active`. */
export function useReviewCommentSteps({
  active,
  scroller,
  targets,
  files,
  onStep,
}: {
  active: boolean;
  scroller: HTMLElement | null;
  targets: readonly ReviewStepTarget[];
  files: readonly { path: string }[];
  onStep: (target: ReviewStepTarget) => void;
}) {
  const [split, setSplit] = useState<ReviewStepSplit>(EMPTY);
  const latest = useRef({ scroller, targets, files, onStep, active });
  latest.current = { scroller, targets, files, onStep, active };
  const measure = useCallback((): ReviewStepSplit => {
    const { scroller, targets, files, active } = latest.current;
    if (!active || !scroller || !targets.length) return EMPTY;
    const fileIndex = new Map(files.map((file, index) => [file.path, index]));
    return splitReviewStepTargets(targets, observe(scroller, fileIndex));
  }, []);
  const publish = useCallback(() => {
    const next = measure();
    setSplit((old) =>
      sameKeys(old.above, next.above) && sameKeys(old.below, next.below) ? old : next,
    );
  }, [measure]);
  useEffect(() => {
    if (!active || !scroller) {
      setSplit(EMPTY);
      return;
    }
    let frame = 0;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; publish(); });
    };
    schedule();
    // Pierre lays out highlighted rows and annotation slots after a frame or two.
    const settle = setTimeout(schedule, 250);
    scroller.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(settle);
      scroller.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [active, scroller, targets, publish]);
  const step = useCallback((direction: -1 | 1) => {
    const now = measure();
    const target = direction < 0 ? now.above.at(-1) : now.below[0];
    if (target) latest.current.onStep(target);
  }, [measure]);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) => {
      if (!event.metaKey || !event.altKey || event.ctrlKey || event.shiftKey || event.repeat) return;
      handleShortcutLetter(event, "k", () => step(-1), controller.signal);
      handleShortcutLetter(event, "j", () => step(1), controller.signal);
    };
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, [active, step]);
  return {
    above: split.above.length,
    below: split.below.length,
    previous: useCallback(() => step(-1), [step]),
    next: useCallback(() => step(1), [step]),
  };
}

function sameKeys(a: readonly ReviewStepTarget[], b: readonly ReviewStepTarget[]): boolean {
  return a.length === b.length && a.every((target, index) => target.key === b[index]!.key);
}

/** Floating pills over the diff: Previous comment at the top when one is
 *  above the view, Next comment at the bottom when one is below. */
export function ReviewCommentSteps({
  above,
  below,
  onPrevious,
  onNext,
}: {
  above: number;
  below: number;
  onPrevious: () => void;
  onNext: () => void;
}) {
  return (
    <>
      {above > 0 && (
        <div className="pointer-events-none absolute inset-x-0 top-11 z-2 flex justify-center">
          <StepPill direction="previous" count={above} onClick={onPrevious} />
        </div>
      )}
      {below > 0 && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 z-2 flex justify-center">
          <StepPill direction="next" count={below} onClick={onNext} />
        </div>
      )}
    </>
  );
}

function StepPill({
  direction,
  count,
  onClick,
}: {
  direction: "previous" | "next";
  count: number;
  onClick: () => void;
}) {
  const previous = direction === "previous";
  const label = previous ? "Previous comment" : "Next comment";
  const shortcut = previous ? PREVIOUS_COMMENT_SHORTCUT : NEXT_COMMENT_SHORTCUT;
  return (
    <Toolbar size="inline" aria-label={label} className="pointer-events-auto">
      <Button
        variant="ghost"
        size="inline"
        data-review-comment-step={direction}
        aria-label={`${label}, ${count} ${previous ? "above" : "below"}`}
        aria-keyshortcuts={previous ? "Meta+Alt+K" : "Meta+Alt+J"}
        onClick={onClick}
      >
        {previous ? <ArrowUp /> : <ArrowDown />}
        {label}
        <span className="text-fg3 tabular-nums">{count}</span>
        <ButtonShortcut keys={shortcut} />
      </Button>
    </Toolbar>
  );
}
