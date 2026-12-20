import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";

/** The checkout and, for a linked worktree, its main repository: each as given and through links. */
export function hostProjectRoots(cwd: string): string[] {
  const roots = [path.resolve(cwd)];
  try {
    const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(path.join(cwd, ".git"), "utf8"))?.[1];
    if (gitDir) {
      const resolved = path.resolve(cwd, gitDir);
      const common = path.resolve(resolved, readFileSync(path.join(resolved, "commondir"), "utf8").trim());
      roots.push(path.basename(common) === ".git" ? path.dirname(common) : common);
    }
  } catch { /* a plain clone, or no repository: the checkout is its own project root */ }
  return [...new Set(roots.flatMap(root => {
    try {
      return [root, realpathSync.native(root)];
    } catch {
      return [root];
    }
  }))];
}
