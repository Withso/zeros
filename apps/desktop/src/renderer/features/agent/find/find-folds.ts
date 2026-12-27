// What find in chat may have to open to show a match: a folded work group, a
// closed step, a sub-agent, a long message. Each registers itself, so find asks
// the page instead of knowing every kind of fold.

import { createContext, useContext, useLayoutEffect, useRef } from "react";

/** Where a match is: the row it is in and the rows around it. */
export interface FindTarget {
  /** The row's `data-find-row`. */
  key: string;
  part: FindPartName;
  /** The message ids that lead to the row: its sub-agents, then its own. */
  path: readonly string[];
}

/** The always visible words of a row, or the detail it opens. */
export type FindPartName = "head" | "body";

export interface FindFold {
  open: boolean;
  reveal(): void;
  holds(target: FindTarget): boolean;
}

export function createFindFolds() {
  const folds = new Set<{ current: FindFold }>();
  return {
    register(fold: { current: FindFold }): () => void {
      folds.add(fold);
      return () => {
        folds.delete(fold);
      };
    },
    /** Opens the mounted folds in front of a match. A fold inside another one
     * mounts after it opened, so ask again until this answers false. */
    reveal(target: FindTarget): boolean {
      let opened = false;
      for (const { current } of [...folds]) {
        if (current.open || !current.holds(target)) continue;
        current.reveal();
        opened = true;
      }
      return opened;
    },
  };
}
export type FindFolds = ReturnType<typeof createFindFolds>;

export const FindFoldsContext = createContext<FindFolds | null>(null);

export function useFindFold(fold: FindFold): void {
  const folds = useContext(FindFoldsContext);
  const latest = useRef(fold);
  useLayoutEffect(() => {
    latest.current = fold;
  });
  useLayoutEffect(() => folds?.register(latest), [folds]);
}
