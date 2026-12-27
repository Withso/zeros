import { useEffect, useMemo, useRef, useState } from "react";
import { FILE_SEARCH_PATTERN_CODE } from "@zeros/protocol/file-search";

import { searchWorkspaceText } from "../../platform/git";
import { addPage, sameQuery, type FileSearchFound, type FileSearchQuery, type FoundFile } from "./file-search-model";
import { patternProblem } from "./pattern-problem";

/** This window: its next search ends the one before. */
const SEARCHER = crypto.randomUUID();
/** The pause after a letter before a search starts. */
const TYPING_MS = 200;

export interface FileSearchProblem {
  /** Why it can't be searched, or null for a search that broke off. */
  message: string | null;
}

const lineCount = (files: readonly FoundFile[]) => files.reduce((sum, { hits }) => sum + hits.length, 0);

/** Searches a workspace's files for `query`, page by page. What was found before
 * stays until something new can take its place. */
export function useFileSearch(folder: string, query: FileSearchQuery, kept: FileSearchFound | null, enabled: boolean): {
  found: FileSearchFound | null;
  problem: FileSearchProblem | null;
  /** More may come. */
  running: boolean;
  /** Searches at once, also again. */
  runNow: () => void;
} {
  const [found, setFound] = useState(kept);
  const [attempt, setAttempt] = useState(0);
  const [ended, setEnded] = useState<{ query: FileSearchQuery; attempt: number; problem: FileSearchProblem | null } | null>(null);
  const shown = useRef(kept);
  const last = useRef({ query, attempt });
  const { text, matchCase, wholeWord, regex } = query;
  const idle = !enabled || !text.trim();
  const unreadable = useMemo(() => (regex ? patternProblem(text) : null), [text, regex]);

  useEffect(() => {
    const search: FileSearchQuery = { text, matchCase, wholeWord, regex };
    const typed = last.current.attempt === attempt && last.current.query.text !== text;
    last.current = { query: search, attempt };
    const show = (next: FileSearchFound | null) => {
      shown.current = next;
      setFound(next);
    };
    if (idle) show(null);
    if (idle || unreadable) return;
    let current = true;
    const run = async () => {
      // Asked again, for a popup that was closed: the list changes once all of it is back.
      const again = shown.current && sameQuery(shown.current.query, search) ? lineCount(shown.current.files) : 0;
      let files: readonly FoundFile[] = [], cursor: string | undefined, problem: FileSearchProblem | null = null;
      try {
        do {
          const page = await searchWorkspaceText(folder, { query: text, matchCase, wholeWord, regex, searcher: SEARCHER, cursor });
          if (!current) return;
          files = addPage(files, page);
          cursor = page.cursor;
          if (!cursor || (files.length && lineCount(files) >= again)) show({ query: search, files, limited: !!page.limited });
        } while (cursor);
      } catch (error) {
        if (!current) return;
        const { code, message } = error as { code?: unknown; message: string };
        problem = { message: code === FILE_SEARCH_PATTERN_CODE || code === "WORKTREE_MISSING" ? message : null };
        if (!problem.message && !again) show({ query: search, files, limited: false });
      }
      setEnded({ query: search, attempt, problem });
    };
    const timer = setTimeout(() => void run(), typed ? TYPING_MS : 0);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [folder, text, matchCase, wholeWord, regex, idle, unreadable, attempt]);

  const over = ended && ended.attempt === attempt && sameQuery(ended.query, query) ? ended : null;
  return {
    found: idle ? null : found,
    problem: unreadable ? { message: unreadable } : over?.problem ?? null,
    running: !idle && !unreadable && !over,
    runNow: () => setAttempt((value) => value + 1),
  };
}
