
import { getSetting, setSetting } from "./settings";

export type RecentProject = {
  path: string;
  name: string;
  lastOpened: number;
};

const KEY = "recent-projects-v1";
const RECENT_LIMIT = 12;

function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

export function rememberProject(path: string): RecentProject {
  const list = getSetting<RecentProject[]>(KEY, []);
  const entry: RecentProject = {
    path,
    name: basename(path) || path,
    lastOpened: Date.now(),
  };
  const deduped = list.filter((p) => p.path !== path);
  const next = [entry, ...deduped].slice(0, RECENT_LIMIT);
  setSetting(KEY, next);
  return entry;
}

/** Recent folders, newest first, that are not registered projects now. */
export function unregisteredRecentFolders(
  registeredRoots: ReadonlySet<string>,
  normalize: (path: string) => string,
): RecentProject[] {
  const seen = new Set<string>();
  return getSetting<RecentProject[]>(KEY, []).filter((entry) => {
    if (!entry || typeof entry.path !== "string" || !entry.path) return false;
    const root = normalize(entry.path);
    if (registeredRoots.has(root) || seen.has(root)) return false;
    seen.add(root);
    return true;
  });
}
