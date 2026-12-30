import type { Workspace } from "../../platform/git";
import { githubRepository } from "../../state/project-identity";
import { isRemoteWorkspaceRow } from "../../state/remote-destination";

interface ParsedPrUrl {
  owner: string;
  repo: string;
  number: number;
}

/** Parse a github.com pull-request URL. Tolerates www., a trailing slash,
 *  and any suffix path/query/hash (/files, /checks, ?diff=split, #issue-…) —
 *  those all still identify the same PR. Returns null for anything else
 *  (non-GitHub hosts, issues, compare pages, plain prose). */
export function parsePrUrl(url: string): ParsedPrUrl | null {
  const m = url
    .trim()
    .match(
      /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/i,
    );
  if (!m) return null;
  return {
    owner: m[1].toLowerCase(),
    repo: m[2].toLowerCase(),
    number: Number(m[3]),
  };
}

export function parsePrSearch(query: string): ParsedPrUrl | null {
  const text = query.trim();
  if (/\s/.test(text)) return null;
  const short = text.match(/^([a-z0-9_-]+)\/([a-z0-9_.-]+)#(\d+)$/i);
  const target = short
    ? { owner: short[1].toLowerCase(), repo: short[2].toLowerCase(), number: Number(short[3]) }
    : parsePrUrl(text);
  return target && Number.isSafeInteger(target.number) && target.number > 0 ? target : null;
}

// Across workspaces a number alone is ambiguous. A saved link takes precedence
// over the current origin, which may have changed since the pull request was saved.
export function matchesPrSearch(
  target: ParsedPrUrl,
  number: number | null,
  url: string | null,
  origin?: string | null,
): boolean {
  if (number !== target.number) return false;
  if (url) {
    const saved = parsePrUrl(url);
    return saved?.number === target.number && saved.owner === target.owner && saved.repo === target.repo;
  }
  const repository = githubRepository(origin);
  return repository?.owner === target.owner && repository.name === target.repo;
}

export function workspaceMatchesPr(
  target: ParsedPrUrl,
  workspace: Workspace,
  origin: string | null | undefined,
): boolean {
  if (isRemoteWorkspaceRow(workspace)) return false;
  return matchesPrSearch(target, workspace.prNumber, workspace.prUrl, origin) ||
    !!workspace.repositories?.some(repo => matchesPrSearch(target, repo.prNumber, repo.prUrl, repo.repository));
}

/** True when `url` points at the active workspace's PR (`prNumber` +
 *  `prUrl`). With a known prUrl the owner/repo must match too; without one
 *  (not yet synced) the PR number alone decides — the active-workspace
 *  context makes a same-number foreign-repo link vanishingly unlikely. */
export function isActivePrUrl(
  url: string,
  prUrl: string | null,
  prNumber: number,
): boolean {
  const target = parsePrUrl(url);
  if (!target || target.number !== prNumber) return false;
  const own = prUrl ? parsePrUrl(prUrl) : null;
  if (own) return target.owner === own.owner && target.repo === own.repo;
  return true;
}
