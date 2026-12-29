/** Derive a project name from the repo root path. Strips trailing
 *  slashes and uses the leaf folder name. */
export function deriveProjectName(repoRoot: string): string {
  const trimmed = repoRoot.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  const name = idx === -1 ? trimmed : trimmed.slice(idx + 1);
  return name || repoRoot;
}

/** Mirror of the engine's `repoSlugFromOriginUrl()`. We re-implement
 *  it here so the renderer can derive slugs without an IPC round-trip
 *  when adding a project. Keep in sync with apps/desktop/src/engine/git/repo.ts. */
export function repoSlugFromOriginUrl(url: string): string {
  if (!url) return "";
  let rest: string;
  const sshMatch = url.match(/^[^@]+@[^:]+:(.+)$/);
  if (sshMatch) {
    rest = sshMatch[1];
  } else {
    const httpMatch = url.match(/^https?:\/\/[^/]+\/(.+)$/);
    rest = httpMatch ? httpMatch[1] : url;
  }
  rest = rest.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  if (!rest) return "";
  return rest
    .toLowerCase()
    .replace(/[/\\]+/g, "-")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Fallback slug when there's no origin URL — uses the path's last
 *  segment. Not as stable as origin-derived but lets folder-only
 *  projects coexist with cloned ones in the sidebar. */
export function repoSlugFromPath(repoRoot: string): string {
  const name = deriveProjectName(repoRoot);
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}
