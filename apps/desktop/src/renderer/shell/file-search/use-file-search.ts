import { useEffect, useMemo, useRef, useState } from "react";
import { FILE_SEARCH_PATTERN_CODE } from "@zeros/protocol/file-search";

import { cloudRepositoryTargets } from "../../platform/bridge/cloud-repository-routing";
import { searchWorkspaceText } from "../../platform/git";
import { repositoryFolderOf } from "../../state/workspace-repositories";
import { addPage, joinParts, sameQuery, type FileSearchFound, type FileSearchPart, type FileSearchQuery, type FoundFile } from "./file-search-model";
import { patternProblem } from "./pattern-problem";

/** This window: its next search ends the one before. */
const SEARCHER = crypto.randomUUID();
/** The pause after a letter before a search starts. */
const TYPING_MS = 200;

export interface FileSearchProblem {
  /** Why it can't be searched, or null for a search that broke off. */
  message: string | null;
  /** The cloud machine is from before this search. */
  outdated?: boolean;
}

const lineCount = (files: readonly FoundFile[]) => files.reduce((sum, { hits }) => sum + hits.length, 0);

const codeOf = (error: unknown) => (error as { code?: unknown }).code;
/** What is wrong with the search itself, and not with one answer. */
const reasonOf = (error: unknown): string | null =>
  codeOf(error) === FILE_SEARCH_PATTERN_CODE || codeOf(error) === "WORKTREE_MISSING" ? (error as Error).message : null;

/** Searches a workspace's files for `query`, page by page. What was found before
 * stays until something new can take its place, also while `enabled` is off. */
export function useFileSearch(folder: string, query: FileSearchQuery, kept: FileSearchFound | null, enabled: boolean): {
  found: FileSearchFound | null;
  problem: FileSearchProblem | null;
  /** More may come. */
  running: boolean;
  /** Searches at once, also again. */
  runNow: () => void;
} {
  const [found, setFound] = useState(enabled ? kept : null);
  const [attempt, setAttempt] = useState(0);
  const [ended, setEnded] = useState<{ query: FileSearchQuery; attempt: number; problem: FileSearchProblem | null } | null>(null);
  const [outdated, setOutdated] = useState(false);
  const shown = useRef(found);
  const last = useRef({ query, attempt });
  const { text, matchCase, wholeWord, regex } = query;
  const blank = !text.trim();
  const unreadable = useMemo(() => (regex ? patternProblem(text) : null), [text, regex]);

  useEffect(() => {
    const search: FileSearchQuery = { text, matchCase, wholeWord, regex };
    const same = last.current.attempt === attempt && sameQuery(last.current.query, search);
    const typed = last.current.attempt === attempt && last.current.query.text !== text;
    last.current = { query: search, attempt };
    const show = (next: FileSearchFound | null) => {
      shown.current = next;
      setFound(next);
    };
    const keeps = enabled || (same && shown.current && sameQuery(shown.current.query, search));
    if (blank || !keeps) show(null);
    if (!enabled) setOutdated(false);
    if (blank || unreadable || !enabled || outdated) return;
    setEnded(null);
    let current = true;
    const finish = (problem: FileSearchProblem | null) => {
      current = false;
      setEnded({ query: search, attempt, problem });
    };
    const run = () => {
      // Asked again, for a popup that was closed: the list changes once all of it is back.
      const again = shown.current && sameQuery(shown.current.query, search) ? lineCount(shown.current.files) : 0;
      const several = cloudRepositoryTargets(folder);
      const parts = (several.length ? several : [folder]).map((target): FileSearchPart & { target: string } =>
        ({ target, folder: several.length ? repositoryFolderOf(target) : null, files: [], over: false, limited: false }));
      const update = () => {
        const next = joinParts(search, parts), over = next.limited || parts.every((part) => part.over);
        const errors = parts.slice(0, next.repositories?.length).flatMap(({ error }) => (error ? [error] : []));
        const message = errors.map(reasonOf).find(Boolean) ?? null, lines = lineCount(next.files);
        if ((over && !errors.length) || (lines >= again && (lines || (over && !message)))) show(lines || next.repositories || !errors.length ? next : null);
        if (over) finish(errors.length ? { message } : null);
      };
      for (const part of parts) void (async () => {
        let cursor: string | undefined;
        try {
          do {
            const page = await searchWorkspaceText(part.target, { query: text, matchCase, wholeWord, regex, searcher: SEARCHER, cursor });
            if (!current) return;
            const files = part.folder === null ? page.files : page.files.map((file) => ({ ...file, path: `${part.folder}/${file.path}` }));
            part.files = addPage(part.files, { files });
            cursor = page.cursor;
            part.over = !cursor;
            part.limited = !!page.limited;
            update();
          } while (cursor && current);
        } catch (error) {
          if (!current) return;
          if (codeOf(error) === "CLOUD_V2_UNSUPPORTED") {
            show(null);
            return setOutdated(true);
          }
          part.over = true;
          part.error = error;
          update();
        }
      })();
    };
    const timer = setTimeout(run, typed ? TYPING_MS : 0);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [folder, text, matchCase, wholeWord, regex, blank, enabled, outdated, unreadable, attempt]);

  const over = ended && ended.attempt === attempt && sameQuery(ended.query, query) ? ended : null;
  const cutOff = !enabled && !!found && sameQuery(found.query, query) && !over;
  return {
    found: blank ? null : found,
    problem: outdated ? { message: null, outdated } : unreadable ? { message: unreadable } : over?.problem ?? (cutOff ? { message: null } : null),
    running: !blank && enabled && !unreadable && !outdated && !over,
    runNow: () => setAttempt((value) => value + 1),
  };
}
