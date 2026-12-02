import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { listKnownRepoRoots } from "../db/projects";
import { listWorkspaces } from "../git/state";

/** Recheck at creation too: an external TOML edit or changed mount can bypass the settings form. */
export function validateWorkspacesPath(value: unknown, repoRoot?: string): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw new Error("Choose an absolute workspaces folder.");
  const expanded = value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value;
  if (!path.isAbsolute(expanded)) throw new Error("Choose an absolute workspaces folder.");
  let root: string;
  try {
    root = realpathSync.native(expanded);
    if (!statSync(root).isDirectory()) throw new Error();
    accessSync(root, constants.W_OK | constants.X_OK);
  } catch {
    throw new Error("Choose an existing, writable workspaces folder.");
  }
  const excluded = [...listKnownRepoRoots(), ...listWorkspaces().map(ws => ws.path)];
  if (repoRoot) excluded.push(repoRoot);
  for (const entry of excluded) {
    let directory = path.resolve(entry);
    try { directory = realpathSync.native(entry); } catch { /* A registered worktree may be offline. */ }
    const relative = path.relative(directory, root);
    if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
      throw new Error("Choose a workspaces folder outside the repository and other workspaces.");
    }
  }
  return root;
}
