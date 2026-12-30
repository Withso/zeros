import type { Branch, CreateWorkspaceArgs, RepoBranchCatalog, RepoRemote } from "../../platform/git";
import { matchesPrSearch, parsePrSearch } from "../pr/pr-url-match";
import type { Project } from "../../state/projects-store";

/** Ephemeral Create intent. Full refs distinguish local and remote namesakes. */
export interface DispatcherBase {
  kind: "branch" | "pr";
  branch: string;
  label: string;
  source: "local" | "github" | "remote";
  prNumber?: number;
  prUrl?: string;
  /** Cloud: a pull request's base branch, the target of the workspace that continues its head. */
  targetBranch?: string;
  localPullRequest?: CreateWorkspaceArgs["basePullRequest"];
}

type SourceOwner = Pick<Project, "id" | "repoRoot" | "repoSlug" | "originUrl">;
export interface DispatcherSourceSelection {
  owner: SourceOwner;
  base: DispatcherBase;
}

export function sourceForProject(
  selection: DispatcherSourceSelection | null,
  project: SourceOwner | null,
): DispatcherBase | null {
  const owner = selection?.owner;
  return owner &&
    project &&
    owner.id === project.id &&
    owner.repoRoot === project.repoRoot &&
    owner.repoSlug === project.repoSlug &&
    owner.originUrl === project.originUrl
    ? selection.base
    : null;
}

export function branchBase(name: string, remote?: RepoRemote): DispatcherBase {
  return {
    kind: "branch",
    branch: remote
      ? `refs/remotes/${remote.name}/${name}`
      : `refs/heads/${name}`,
    label: name,
    source: remote ? (remote.isGitHub ? "github" : "remote") : "local",
  };
}

/** Mirrors the engine's remote default → local default → root HEAD fallback.
 * Unknown data stays unknown; never invent a main branch for an unread repo. */
export function defaultDispatcherBase(
  catalog: RepoBranchCatalog | undefined,
  localBranches: Branch[],
  repoRoot: string,
): DispatcherBase | null {
  if (!catalog) return null;
  const name = catalog.effectiveBase;
  const remote = catalog.remotes.find((r) => r.name === catalog.listedRemote);
  if (remote && catalog.branches.some((b) => b.name === name)) {
    return branchBase(name, remote);
  }
  const localDefault = localBranches.find((b) => b.name === name);
  const head = localBranches.find((b) => b.worktreePath === repoRoot);
  const fallback = localDefault ?? head;
  return fallback ? branchBase(fallback.name) : null;
}

/** A branch a Create link names, as the source picker would pick it: a
 * listed remote branch first, then a local one. "wait" until the fetched
 * remote list and local branches have answered; null when neither has it. */
export function linkedBranchBase(
  name: string,
  sources: {
    catalogs: readonly (RepoBranchCatalog | undefined)[];
    fetched: boolean;
    localBranches: readonly Branch[] | undefined;
    localKnown: boolean;
  },
): DispatcherBase | null | "wait" {
  for (const catalog of sources.catalogs) {
    if (catalog?.branchSource !== "remote" || !catalog.branches.some((b) => b.name === name)) continue;
    const remote = catalog.remotes.find((r) => r.name === catalog.listedRemote);
    if (remote) return branchBase(name, remote);
  }
  if (!sources.fetched || !sources.localKnown) return "wait";
  return sources.localBranches?.some((b) => b.name === name) ? branchBase(name) : null;
}

/** A Local pick a switch to Cloud should keep visible. A local-only branch is
 * kept so Cloud says why it can't be used (cloudSourceBaseBranch's reason)
 * instead of silently falling back to the default; anything else has a Cloud
 * pick of its own. Each Local pick is carried once, so choosing another Cloud
 * source afterwards is never undone. */
export function localSourceForCloud(
  base: DispatcherBase | null,
  carried: string | null,
): { base: DispatcherBase; key: string } | null {
  if (!base || base.source !== "local") return null;
  const key = JSON.stringify([base.kind, base.branch]);
  return key === carried ? null : { base, key };
}


function searchRanked<T>(rows: readonly T[], query: string, rank: (row: T, q: string) => number): readonly T[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows
    .map((row, index) => ({ row, index, rank: rank(row, q) }))
    .filter(entry => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(entry => entry.row);
}

/** Exact name, then prefix, then substring; list order within each. */
export function searchBranches<T extends { name: string }>(rows: readonly T[], query: string): readonly T[] {
  return searchRanked(rows, query, (row, q) => {
    const name = row.name.toLowerCase();
    return name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : -1;
  });
}

/** Number matches (exact, then prefix) first, then title or head branch. */
export function searchPullRequests<T extends { number: number; url: string; title: string; headBranch: string }>(
  rows: readonly T[],
  query: string,
): readonly T[] {
  const pr = parsePrSearch(query);
  if (pr) return rows.filter(row => matchesPrSearch(pr, row.number, row.url));
  return searchRanked(rows, query, (row, q) => {
    const number = String(row.number);
    const digits = q.replace(/^#/, "");
    if (digits === number) return 0;
    if (digits && number.startsWith(digits)) return 1;
    return `${row.title} ${row.headBranch} ${row.number}`.toLowerCase().includes(q) ? 2 : -1;
  });
}
