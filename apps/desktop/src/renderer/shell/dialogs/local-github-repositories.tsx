import { useMemo, useState } from "react";
import { GithubIcon, Input } from "../../shared/ui";
import { Button } from "../../shared/ui/primitives";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { ghAuthSnapshot, ghRepoList, type GithubRepositoryRow } from "../../platform/git";
import { useNativeRuntime } from "../../platform/runtime";
import { ghAuthStatusCache, GITHUB_READ_MAX_AGE_MS } from "../../state/read-caches";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { githubAuthSnapshotKey } from "../../features/settings/github-auth-prefetch";
import { relTime } from "../workbench/tabs/review-model";

/** Keyed by the Mac's GitHub method and login, so another account reads its own list. */
export const localGithubRepositoriesCache = new KeyedAsyncCache<GithubRepositoryRow[]>({ maxEntries: 4 });

export function repositoryUrl(row: Pick<GithubRepositoryRow, "owner" | "name">): string {
  return `https://github.com/${row.owner}/${row.name}`;
}

/** Search across owner/name; GitHub's most-recently-pushed order is kept. */
export function filterRepositories(rows: readonly GithubRepositoryRow[], query: string): GithubRepositoryRow[] {
  const needle = query.trim().toLowerCase();
  return needle ? rows.filter(row => `${row.owner}/${row.name}`.toLowerCase().includes(needle)) : [...rows];
}

/** The Mac's GitHub repositories above the clone dialog's URL box; picking one fills the URL. */
export function LocalGithubRepositories({ accountId, active, selectedUrl, onPick }: {
  accountId: string | undefined; active: boolean; selectedUrl: string; onPick(url: string): void;
}) {
  const connected = useNativeRuntime().ready;
  const auth = useRecoveringRead(ghAuthStatusCache, githubAuthSnapshotKey(accountId),
    () => ghAuthSnapshot(accountId ? { userId: accountId } : undefined), { enabled: active, maxAgeMs: GITHUB_READ_MAX_AGE_MS, connected });
  const method = auth.data?.selectedMethod;
  const login = method && auth.data?.methods[method].configured ? auth.data.methods[method].login : undefined;
  const list = useRecoveringRead(localGithubRepositoriesCache, method && login ? JSON.stringify([method, login]) : null,
    () => ghRepoList(), { enabled: active, maxAgeMs: 60_000, connected });
  const [query, setQuery] = useState("");
  const rows = useMemo(() => filterRepositories(list.data ?? [], query), [list.data, query]);
  // Without a GitHub sign-in on this Mac, the URL box below is the whole dialog, as before.
  if (!login) return null;
  const loading = !list.data && !list.error;
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor="og-repositories" className="text-fg1 text-sm font-medium">Your repositories</label>
      <Input id="og-repositories" aria-label="Search your GitHub repositories" placeholder="Search repositories" value={query}
        onChange={event => setQuery(event.target.value)} spellCheck={false} className="text-xs" />
      <div className="border-border1 flex h-44 flex-col gap-0.5 overflow-y-auto rounded-md border p-1" aria-label="Your GitHub repositories"
        aria-busy={loading || undefined} role="group">
        {list.error && !list.data ? (
          <p className="text-fg3 m-0 p-1.5 text-xs" role="status">Couldn't list your repositories. Paste a URL below.</p>
        ) : loading ? (
          <p className="text-fg3 m-0 p-1.5 text-xs" role="status">Loading repositories…</p>
        ) : rows.length === 0 ? (
          <p className="text-fg3 m-0 p-1.5 text-xs">{query ? "No repository matches." : "No repositories yet."}</p>
        ) : rows.map(row => {
          const url = repositoryUrl(row);
          const pushed = row.pushedAt ? Date.parse(row.pushedAt) : NaN;
          return (
            <Button key={`${row.owner}/${row.name}`} variant="ghost" className="w-full shrink-0 justify-start"
              aria-pressed={selectedUrl.trim() === url} onClick={() => onPick(url)}>
              <GithubIcon className="text-fg3 size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-left">{row.owner}/{row.name}</span>
              {Number.isFinite(pushed) && <span className="text-fg3 shrink-0 text-3xxs">{`Pushed ${relTime(pushed)}`}</span>}
            </Button>
          );
        })}
      </div>
    </div>
  );
}
