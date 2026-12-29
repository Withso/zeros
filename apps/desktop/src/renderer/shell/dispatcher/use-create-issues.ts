// The issues of Create's source menus. An issue is no source: the workspace still begins with the
// chosen branch, and the issue goes into the message.
import { useEffect, useRef, useState } from "react";
import { GITHUB_ISSUE_SEARCH_LIMIT, type GithubIssue, type GithubIssueList, type GithubIssueRow } from "@zeros/protocol/github-issues";
import { GithubAccessError, type IssueReads } from "../../platform/github-issues";
import { githubIssuesCache, GITHUB_READ_MAX_AGE_MS } from "../../state/read-caches";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { toast } from "../../shared/ui/primitives/elements";
import { searchIssues } from "./create-issue";

const NONE: GithubIssueRow[] = [];
const SEARCH_DELAY_MS = 300;
const cacheKey = (readKey: string, search: string) => JSON.stringify([readKey, search]);

/** Where a picked issue goes, and where a person changes what their GitHub connection may read. */
export interface IssueActions {
  onPick(issue: GithubIssue): void;
  onOpenSettings(): void;
}

/** Reads them before the menu opens at them. */
export function warmIssues(readKey: string, reads: IssueReads): void {
  void githubIssuesCache.load(cacheKey(readKey, ""), () => reads.list(readKey, ""), { maxAgeMs: GITHUB_READ_MAX_AGE_MS }).catch(() => {});
}

/** A repository's open issues, with GitHub's own search once it has more of them than were loaded. */
export function useCreateIssues({ readKey, reads, actions, query, shown, connected, close }: {
  readKey: string | null;
  reads: IssueReads | undefined;
  actions: IssueActions | undefined;
  query: string;
  /** The menu is open at its issues. */
  shown: boolean;
  connected?: boolean;
  close(): void;
}) {
  const q = query.trim().toLowerCase().slice(0, GITHUB_ISSUE_SEARCH_LIMIT), [settled, setSettled] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(q), q ? SEARCH_DELAY_MS : 0);
    return () => window.clearTimeout(timer);
  }, [q]);
  const load = (key: string): Promise<GithubIssueList> => {
    const [from, search] = JSON.parse(key) as [string, string];
    return reads!.list(from, search);
  };
  const options = { enabled: shown && !!reads, connected, maxAgeMs: GITHUB_READ_MAX_AGE_MS };
  const list = useRecoveringRead(githubIssuesCache, readKey && cacheKey(readKey, ""), load, options);
  const searches = !!list.data?.more && !!q, asked = searches && settled === q;
  const found = useRecoveringRead(githubIssuesCache, readKey && asked ? cacheKey(readKey, q) : null, load, options);
  // Their account may read them no more, so rows from before go too.
  const refused = list.error instanceof GithubAccessError ? list.error : null;
  const rows = refused ? NONE : searchIssues(list.data?.issues ?? NONE, asked ? found.data?.issues ?? NONE : NONE, q);

  const [wanted, setWanted] = useState<{ number: number } | null>(null);
  // Only the last pick counts, and none once the menu closed or shows something else.
  const last = useRef(wanted), picked = useRef(false);
  const want = (pick: typeof wanted) => { last.current = pick; setWanted(pick); };
  useEffect(() => () => {
    if (last.current) toast.info(`Issue #${last.current.number} wasn't attached.`);
    want(null);
  }, [readKey, shown]);
  const settingsAction = (error: Error | null) => error instanceof GithubAccessError && actions ? { label: "Open GitHub settings", onClick: actions.onOpenSettings } : undefined;
  const pick = async (number: number) => {
    if (!readKey || !reads || !actions || last.current?.number === number) return;
    const mine = { number };
    want(mine);
    try {
      const issue = await reads.read(readKey, number);
      if (last.current !== mine) return;
      want(null);
      picked.current = true;
      close();
      actions.onPick(issue);
    } catch (error) {
      if (last.current !== mine) return;
      want(null);
      const failed = error instanceof Error ? error : new Error(String(error));
      toast.error(failed.message, { action: settingsAction(failed) });
    }
  };

  const error = refused ?? ((!list.data && list.error) || (rows.length === 0 && asked && !found.data && found.error) || null);
  return {
    rows, reading: wanted?.number, pick, error,
    loading: list.loading || (rows.length === 0 && searches && (!asked || found.loading)),
    /** The rows are those from before: GitHub didn't answer again. */
    stale: error ? null : list.error ?? (asked ? found.error : null),
    settingsAction: settingsAction(error),
    /** There are older ones than these. */
    more: !!list.data?.more && !q,
    refreshing: list.refreshing || found.refreshing,
    refresh: () => {
      void list.refresh();
      if (asked) void found.refresh();
    },
    emptyLabel: list.data?.off ? "Issues are turned off in this repository." : q ? "No open issues match your search." : "No open issues on this repo.",
    /** The caret stays in the message, so the closing menu doesn't take it back. */
    onCloseAutoFocus: (event: Event) => {
      if (picked.current) event.preventDefault();
      picked.current = false;
    },
  };
}
