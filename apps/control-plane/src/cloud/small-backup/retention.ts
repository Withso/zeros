import type { Repository, SmallBackup } from "./format.js";

export type Saves = { latest: SmallBackup; older?: SmallBackup; expiresAt: number };

export function available(saves: Saves | undefined, now: number) {
  return saves && now < saves.expiresAt ? saves : undefined;
}

// Both slots follow the workspace's real use. Capturing or reading a save
// never starts a new fourteen-day period.
export function remember(previous: Saves | undefined, latest: SmallBackup, lastUse: number): Saves {
  const current = available(previous, lastUse);
  const complete = current?.latest.omitted.length ? current.older : current?.latest;
  const expiresAt = lastUse + 14 * 86_400_000;
  if (latest.omitted.length && complete) return { latest, older: complete, expiresAt };
  return { latest, expiresAt };
}

// Absence alone can mean a deliberate deletion. Recover older edits only
// where the newest inventory explicitly says it couldn't save something.
export function olderParts(save: SmallBackup, older: SmallBackup, id: string): Repository | undefined {
  const repo = older.repositories.find(r => r.id === id);
  const newest = save.repositories.find(r => r.id === id);
  if (!repo || !newest || older.omitted.length) return;
  const missing = save.omitted.filter(o => o.repository === id);
  const trees = repo.trees.flatMap(tree => {
    const paths = new Set(missing.filter(o => o.tree === tree.name).map(o => o.path));
    if (!paths.size) return [];
    if (!newest.trees.some(t => t.name === tree.name)) return [tree];
    const edits = tree.edits.filter(edit => paths.has(edit.path));
    return edits.length ? [{ ...tree, edits }] : [];
  });
  const branches = repo.branches.filter(([name]) => missing.some(o => o.tree === name) &&
    !newest.branches.some(([key]) => key === name));
  if (missing.some(o => o.tree.startsWith("stash@{"))) {
    repo.stashes.forEach((hash, i) => {
      if (!newest.stashes.includes(hash)) branches.push(["stash-" + i, hash]);
    });
  }
  if (trees.length || branches.length) return { ...repo, trees, branches, stashes: [] };
}
