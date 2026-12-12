export type GitValidationError = (message: string) => Error;
export type GitResetMode = "soft" | "mixed" | "hard";

export function validateGitReference(value: unknown, label: string, invalid: GitValidationError): string {
  if (typeof value !== "string" || value.length === 0) throw invalid(`${label}: must be a non-empty string`);
  if (value.startsWith("-")) throw invalid(`${label}: "${value}" starts with "-" (looks like a flag)`);
  if (value.includes("\0")) throw invalid(`${label}: contains a NUL byte`);
  return value;
}

export function requireGitPaths(paths: unknown, context: string, invalid: GitValidationError): string[] {
  if (!Array.isArray(paths) || paths.length === 0) throw invalid(`${context}: 'paths' must be a non-empty array of strings`);
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    if (typeof path !== "string" || path.length === 0) throw invalid(`${context}: paths[${i}] must be a non-empty string`);
    if (path.startsWith("-")) throw invalid(`${context}: paths[${i}] starts with "-" (looks like a flag)`);
  }
  return paths as string[];
}

export function validateGitReset(options: { mode: unknown; ref?: unknown; confirm?: unknown }, invalid: GitValidationError): { mode: GitResetMode; ref: string } {
  const { mode } = options;
  if (mode !== "soft" && mode !== "mixed" && mode !== "hard") throw invalid(`reset: invalid mode '${String(mode)}' (expected soft|mixed|hard)`);
  if (mode === "hard" && options.confirm !== true) throw invalid("reset --hard discards working-tree changes; pass confirm:true");
  return { mode, ref: validateGitReference(options.ref ?? "HEAD", "reset.ref", invalid) };
}

export const gitResetArgs = (mode: GitResetMode, target: string): string[] => ["reset", `--${mode}`, target];

export function gitRestoreArgs(options: { paths: unknown; source: unknown; staged?: unknown }, invalid: GitValidationError): string[] {
  const paths = requireGitPaths(options.paths, "restoreFrom", invalid);
  const source = validateGitReference(options.source, "restoreFrom.source", invalid);
  return ["restore", "--source", source, "--worktree", ...(options.staged !== false ? ["--staged"] : []), "--", ...paths.map(path => `:(literal)${path}`)];
}

/** A missing base and no tracking refs also occur before the first fetch of an
 * established repository. An unrelated orphan branch is not evidence of shared history. */
export async function hasIndependentHeadRoots(read: (args: string[]) => Promise<string>): Promise<boolean> {
  try {
    if ((await read(["rev-parse", "--is-shallow-repository"])).trim() !== "false") return false;
    const hasOtherBranch = async (contains?: string) => {
      const refs = await read(["for-each-ref", "--count=2", "--format=%(HEAD)%(refname)",
        ...(contains ? ["--contains", contains] : []), "refs/heads"]);
      return refs.trim().split("\n").some(ref => ref.trim().startsWith("refs/heads/"));
    };
    if (!await hasOtherBranch()) return true;
    const roots = (await read(["rev-list", "--max-parents=0", "HEAD"])).trim();
    if (!roots) return false;
    for (const root of roots.split("\n")) {
      if (await hasOtherBranch(root)) return false;
    }
    return true;
  } catch { return false; }
}

export type GitPullStrategy = "rebase" | "merge";

/** The strategy plain `git pull` would choose: `branch.<name>.rebase`, then `pull.rebase`. Any true-like value
 * (including `merges` and `interactive`) rebases and a false-like value merges. Unset rebases. */
export async function configuredPullStrategy(branch: string, read: (args: string[]) => Promise<string>): Promise<GitPullStrategy> {
  const get = async (key: string) => {
    try { return (await read(["config", "--get", key])).trim() || null; } catch { return null; }
  };
  const value = (await get(`branch.${branch}.rebase`)) ?? (await get("pull.rebase"));
  return value !== null && /^(false|no|off|0)$/i.test(value) ? "merge" : "rebase";
}
