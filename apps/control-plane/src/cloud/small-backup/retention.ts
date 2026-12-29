import type { Omission, Repository, SmallBackup } from "./format.js";

export const expiresAfterUse = (lastUse: number) => lastUse + 14 * 86_400_000;
export type Saves = { latest: SmallBackup; older?: SmallBackup; expiresAt: number };

export function available(saves: Saves | undefined, now: number) {
  return saves && now < saves.expiresAt ? saves : undefined;
}

// Both slots follow the workspace's real use. Capturing or reading a save
// never starts a new fourteen-day period.
export function remember(previous: Saves | undefined, latest: SmallBackup, lastUse: number): Saves {
  const current = available(previous, lastUse);
  const result: Saves = { latest, expiresAt: expiresAfterUse(lastUse) };
  if (!current || !latest.omitted.length) return result;
  const older = bestPrior(latest, current.latest, current.older);
  if (older) result.older = older;
  return result;
}

type Inventory = Pick<SmallBackup, "project" | "repositories" | "omitted">;

export function bestPrior<T extends Inventory>(latest: Inventory, ...candidates: (T | undefined)[]) {
  let best = 0, selected: T | undefined;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const score = coverage(latest, candidate).count;
    if (score > best) {
      selected = candidate;
      best = score;
    }
  }
  return selected;
}

export const hasGaps = (save: Inventory) => save.omitted.some(o => o.reason !== "missing" && o.reason !== "drive");

const key = (repository: string, tree: string, path: string) => JSON.stringify([repository, tree, path]);
const gapKey = (o: Omission) => key(o.repository, o.tree, o.reason === "outside" ? "" : o.path);

// Count each recoverable item once, even when both inventory and Git name
// it. Absence alone can mean a deliberate deletion.
function coverage(save: Inventory, older: Inventory) {
  const gaps = new Set(save.omitted.filter(o => o.reason !== "missing" && o.reason !== "drive").map(gapKey));
  // A staged fallback can still lack the working file. A flattened
  // history, on the other hand, can supply a whole missing worktree.
  const priorFiles = new Set(older.omitted.filter(o => o.path && o.reason !== "outside").map(gapKey));
  const filled = new Set<string>();
  function fills(id: string, tree: string, path = "") {
    const item = key(id, tree, path);
    if (!gaps.has(item) || priorFiles.has(item)) return false;
    filled.add(item);
    return true;
  }
  const project = older.project.filter(p => fills("", "project") || fills("", "project", p.path));
  const repositories = new Map<string, Repository>();
  for (const repo of older.repositories) {
    const { id } = repo;
    const newest = save.repositories.find(r => r.id === id);
    const all = !newest && fills(id, "");
    if (!newest && !all) continue;
    const names = new Set(newest?.trees.map(t => t.name));
    const heads = new Map(newest?.branches);
    const stashes = new Set(newest?.stashes);
    const trees = repo.trees.flatMap(tree => {
      if (all || (!names.has(tree.name) && fills(id, tree.name))) return [tree];
      const edits = tree.edits.filter(edit => fills(id, tree.name, edit.path));
      return edits.length ? [{ ...tree, edits }] : [];
    });
    const branches = repo.branches.filter(([name, hash]) =>
      heads.get(name) !== hash &&
      (all || fills(id, name) || fills(id, "refs")));
    repo.stashes.forEach((hash, i) => {
      if (!stashes.has(hash) && (all || fills(id, "stash@{" + i + "}") || fills(id, "refs"))) {
        branches.push(["stash-" + i, hash]);
      }
    });
    if (trees.length || branches.length) repositories.set(id, { ...repo, trees, branches, stashes: [] });
  }
  return { count: filled.size, repositories, project };
}

export function olderParts(save: SmallBackup, older: SmallBackup, id: string) {
  return coverage(save, older).repositories.get(id);
}

export function olderProjectFiles(save: SmallBackup, older: SmallBackup) {
  return coverage(save, older).project;
}
