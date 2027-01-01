// Working-tree mutation ops: reset, discard, restore-from, clean (D.3).
// All shell out via git-exec. The destructive ones (`--hard` reset,
// clean) require an explicit `confirm: true` so a mis-wired UI button
// can't wipe work silently — the IPC layer surfaces the confirmation.

import { lstatSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { activeDesignDirectoryNameFor } from "../design/directory-registry";
import { resolveRepoForGitOp } from "./worktree";
import { runGit, runGitRead } from "./git-exec";
import { validateGitReset, gitResetArgs, gitRestoreArgs } from "@zeros/protocol/git-review-actions";
import { GitError } from "./errors";
import { prepareDesignSafeIntegration } from "./design-draft-guard";

const invalid = (message: string) => new GitError({ code: "VALIDATION_FAILED", message });

// ── reset ────────────────────────────────────────────────

export type ResetMode = "soft" | "mixed" | "hard";

export interface ResetOptions {
  workspaceId: string;
  /** Ref to reset HEAD to. Defaults to "HEAD" (un-stage everything for
   *  mixed; no-op move for soft). */
  ref?: string;
  mode: ResetMode;
  /** Required `true` for mode:'hard' — it discards working-tree changes. */
  confirm?: boolean;
}

export async function reset(opts: ResetOptions, beforeSpawn?: () => void): Promise<void> {
  const ws = await resolveRepoForGitOp(opts.workspaceId);
  const { mode, ref } = validateGitReset(opts, invalid);
  const target =
    mode === "hard"
      ? await prepareDesignSafeIntegration({
          workspaceId: opts.workspaceId,
          path: ws.path,
          repoRoot: ws.repoRoot,
          target: ref,
          operation: "Hard reset",
          comparison: "tree-transition",
          rejectAnyDirtyDesign: true,
        })
      : ref;
  await runGit(ws.path, gitResetArgs(mode, target), { beforeSpawn });
}

// ── discard (restore working tree) ───────────────────────

export interface DiscardOptions {
  workspaceId: string;
  paths: string[];
}

function filePaths(paths: string[], context: string): string[] {
  // requireGitPaths rejects leading dashes, which are safe in literal pathspecs after --.
  if (!Array.isArray(paths) || !paths.length) throw invalid(`${context} requires file paths.`);
  return paths.map(value => {
    const name = typeof value === "string" ? value.replace(/^\.\//, "") : "";
    if (name.endsWith("/")) throw unsafe();
    if (
      name.includes("\0") || (sep === "\\" && (name.includes("\\") || /^[A-Za-z]:/.test(name))) ||
      name.split("/").some(part => !part || part === "." || part === ".." || part === ".git")
    )
      throw invalid(`${context} requires exact repository-relative paths.`);
    return name;
  });
}

const literal = (name: string) => `:(literal)${name}`;
const unsafe = () => new GitError({ code: "GIT_STATE_CHANGED", message: "Discarding could delete other files." });

function inspectFile(root: string, name: string) {
  // The workspace itself may be reached through a link. Stop at any link below it.
  let path = root;
  const parts = name.split("/");
  for (const [i, part] of parts.entries()) {
    path = join(path, part);
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!info || i === parts.length - 1) return info;
    if (!info.isDirectory()) throw unsafe();
  }
}

async function discardSource(root: string) {
  try {
    return (await runGitRead(root, ["rev-parse", "--verify", "--quiet", "HEAD"])).stdout.trim();
  } catch (error) {
    // Only an unborn HEAD permits discarding against the empty tree.
    if (!(error instanceof GitError) || error.context?.exitCode !== 1) throw error;
    return (await runGitRead(root, ["hash-object", "-t", "tree", "--stdin"], { input: "" })).stdout.trim();
  }
}

async function checkDiscard(root: string, paths: string[], specs: string[]) {
  const [source, index] = await Promise.all([
    discardSource(root),
    runGitRead(root, ["ls-files", "--stage", "-z", "--", ...specs]),
  ]);
  const selected = new Set(paths);
  const modules = new Set<string>();
  for (const entry of index.stdout.split("\0")) {
    if (!entry) continue;
    const name = entry.slice(entry.indexOf("\t") + 1);
    if (!selected.has(name)) throw unsafe();
    if (entry.startsWith("160000 ")) modules.add(name);
  }
  // ls-files includes intent-to-add placeholders even when the staged diff
  // still shows a deletion at the source of a rename.
  const [tree, deletions] = await Promise.all([
    runGitRead(root, ["ls-tree", "-z", source, "--", ...specs]),
    runGitRead(root, [
      "diff", "--cached", "--no-renames", "--diff-filter=D", "--name-only", "-z", source, "--", ...specs,
    ]),
  ]);
  const parents = new Set<string>();
  const deleted = new Set(deletions.stdout.split("\0").filter(Boolean));
  for (const entry of tree.stdout.split("\0")) {
    if (!entry) continue;
    const name = entry.slice(entry.indexOf("\t") + 1);
    if (entry.startsWith("040000 ") || !selected.has(name)) throw unsafe();
    if (entry.startsWith("160000 ")) modules.add(name);
    else modules.delete(name);
    if (!deleted.has(name)) continue;
    for (let parent = dirname(name); parent !== "."; parent = dirname(parent)) parents.add(parent);
  }
  if (parents.size) {
    // A staged file at a parent can be gone from disk but still displaced by restore.
    const { stdout } = await runGitRead(root, [
      "diff", "--cached", "--no-renames", "--ita-visible-in-index", "--diff-filter=A", "--name-only", "-z",
      source, "--", ...Array.from(parents, literal),
    ]);
    if (stdout.split("\0").some(name => parents.has(name))) throw unsafe();
  }

  // Restrict the common case to the selected paths. Filtering by source alone
  // hides renames, so only look across the index for occupied deletions.
  const occupied = new Set([...deleted].filter(name => inspectFile(root, name)));
  const aliases = new Map<string, string>();
  if (occupied.size) {
    const { stdout } = await runGitRead(root, [
      "diff", "--cached", "--find-renames", "--diff-filter=R", "--name-status", "-z", source, "--",
    ]);
    const fields = stdout.split("\0");
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const old = fields[i + 1]!;
      if (occupied.has(old)) aliases.set(old, fields[i + 2]!);
    }
  }
  function checkDisk() {
    for (const name of paths) {
      const info = inspectFile(root, name);
      if (!info) {
        if (aliases.has(name)) throw unsafe();
        continue;
      }
      if (info.isDirectory() && !modules.has(name)) throw unsafe();
      if (deleted.has(name) && !occupied.has(name)) throw unsafe();
      const destination = aliases.get(name);
      if (!destination) continue;
      // Case and Unicode aliases can name one directory entry. Hard links
      // share an inode too, but removing either name would lose an entry.
      const other = selected.has(destination) && inspectFile(root, destination);
      if (!other || info.nlink !== 1n || info.dev !== other.dev || info.ino !== other.ino) throw unsafe();
    }
  }
  return { source, checkDisk, aliases, index: index.stdout };
}

export async function discardFiles(opts: DiscardOptions, beforeSpawn?: () => void): Promise<void> {
  const ws = await resolveRepoForGitOp(opts.workspaceId);
  let paths = filePaths(opts.paths, "discard");
  // The active Design folder is also an explicit whole-document selection.
  // Expand its tracked files so each still receives the file-level checks.
  const design = activeDesignDirectoryNameFor(ws.path);
  if (design && paths.includes(design) && inspectFile(ws.path, design)?.isDirectory()) {
    const { stdout } = await runGitRead(ws.path, ["ls-files", "-z", "--with-tree=HEAD", "--", literal(design)]);
    const files = stdout.split("\0").filter(Boolean);
    if (!files.length || files.includes(design)) throw unsafe();
    paths = filePaths([...new Set([...paths.filter(name => name !== design), ...files])], "discard");
  }
  let specs = paths.map(literal);
  const { source, checkDisk, aliases, index } = await checkDiscard(ws.path, paths, specs);
  const checked = () => { checkDisk(); beforeSpawn?.(); };
  const restore = ["restore", `--source=${source}`, "--staged", "--no-recurse-submodules"];
  const pairSpecs = [...aliases].flat().map(literal);
  const destinations = new Set(aliases.values());
  if (aliases.size) {
    // Git visits names in index order and can unlink the file it just wrote.
    // Reset both spellings in the index first, leaving the file intact if interrupted.
    await runGit(ws.path, [...restore, "--", ...pairSpecs], { beforeSpawn: checked });
    specs = paths.filter(name => !destinations.has(name)).map(literal);
  }
  try {
    await runGit(ws.path, [...restore, "--worktree", "--", ...specs], { beforeSpawn: checked });
  } catch (error) {
    if (!aliases.size) throw error;
    // Undo only our index change. Leave newer staging at either spelling alone.
    const changed = await runGitRead(ws.path, [
      "diff", "--cached", "--ita-visible-in-index", "--name-only", "-z", source, "--", ...pairSpecs,
    ]);
    if (!changed.stdout) {
      const remove = Array.from(aliases.keys(), name => `0 ${"0".repeat(source.length)}\t${name}`);
      const saved = index.split("\0").filter(entry => destinations.has(entry.slice(entry.indexOf("\t") + 1)));
      await runGit(ws.path, ["update-index", "-z", "--index-info"], { input: [...remove, ...saved, ""].join("\0") });
    }
    throw error;
  }
}

// ── restore from a source ref ────────────────────────────

export interface RestoreFromOptions {
  workspaceId: string;
  paths: string[];
  /** Ref/commit to restore the paths' content from (e.g. "HEAD~1"). */
  source: string;
  /** Also overwrite the index (default true so the file matches source). */
  staged?: boolean;
}

export async function restoreFrom(opts: RestoreFromOptions, beforeSpawn?: () => void): Promise<void> {
  const ws = await resolveRepoForGitOp(opts.workspaceId);
  await runGit(ws.path, gitRestoreArgs(opts, invalid), { beforeSpawn });
}

// ── clean ────────────────────────────────────────────────

export interface CleanOptions {
  workspaceId: string;
  /** Limit to these paths; omit to clean the whole worktree. */
  paths?: string[];
  /** Also remove untracked directories (`-d`). Default true. */
  directories?: boolean;
  /** Required `true` — clean permanently deletes untracked files. */
  confirm: boolean;
}

export interface CleanResult {
  removed: string[];
}

export async function clean(opts: CleanOptions, beforeSpawn?: () => void): Promise<CleanResult> {
  const ws = await resolveRepoForGitOp(opts.workspaceId);
  if (opts.confirm !== true) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "clean permanently deletes untracked files; pass confirm:true",
    });
  }
  const args = ["clean", "-f"];
  if (opts.directories !== false) args.push("-d");
  const paths = opts.paths?.length ? filePaths(opts.paths, "clean") : [];
  if (paths.length) args.push("--", ...paths.map(literal));
  const { stdout } = await runGit(ws.path, args, {
    beforeSpawn: () => {
      for (const name of paths) if (inspectFile(ws.path, name)?.isDirectory()) throw unsafe();
      beforeSpawn?.();
    },
  });
  // `git clean -f` prints "Removing <path>" per entry.
  const removed = stdout
    .split("\n")
    .map((l) => l.replace(/^Removing /, "").trim())
    .filter(Boolean);
  return { removed };
}
