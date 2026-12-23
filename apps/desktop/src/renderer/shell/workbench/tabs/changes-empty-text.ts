const EMPTY: Record<string, string> = {
  "last-turn": "No agent changes recorded yet",
  turns: "No agent changes recorded yet",
  staged: "No staged changes",
  unstaged: "No unstaged changes",
  uncommitted: "No uncommitted changes",
  all: "No branch changes",
};

/** `trackedOnly`: new files are left out, so "no changes" could be wrong. */
export function emptyChangesText(scope: string, trackedOnly: boolean): string {
  if (trackedOnly && ["uncommitted", "unstaged", "all"].includes(scope)) return "No changes to tracked files";
  return EMPTY[scope] ?? "No changes in this selection";
}
