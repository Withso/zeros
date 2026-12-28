import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ArchiveLoss } from "@zeros/protocol/remote-archive";
import { mapBounded } from "./bounded-parallel";
import { allChangesFloor } from "./diff";
import { GitError } from "./errors";
import { runGitRead } from "./git-exec";
import { changedSubmodules, checkoutOf } from "./git-programs";
import { otherEntries, repositoryNames } from "./nested-repositories";
import { submodulesWithOwnCommits } from "./submodule-commits";
import { unseenSubmodules } from "./submodules";
import type { ArchiveOptions, Workspace } from "./types";
import { readWorktreeGitMetadata } from "./worktree-registry";

const within = (root: string, target: string) => target === root || target.startsWith(root + path.sep);

async function outside(root: string, cwd: string, url: string): Promise<boolean> {
  if (!url || /[\r\n]/.test(url)) return false;
  if (/^(?:https?|ssh|git):\/\//i.test(url) || /^[^/:]+@[^/:]+:/.test(url)) return true;
  const local = /^file:/i.test(url) ? fileURLToPath(url) : path.resolve(cwd, url);
  return !within(root, await realpath(local));
}

/** Only a linked checkout whose registration points back here shares its history with another worktree. */
async function sharedOutside(root: string, cwd: string, modules: string | undefined): Promise<boolean> {
  const link = path.join(cwd, ".git"), stat = await lstat(link);
  if (stat.isDirectory()) return false;
  const target = stat.isFile() && /^gitdir: (.+)$/.exec(readWorktreeGitMetadata(link) ?? "")?.[1];
  if (!target) throw new Error("Unknown checkout");
  const admin = await realpath(path.resolve(cwd, target));
  if (modules && within(modules, admin)) return false;
  const back = readWorktreeGitMetadata(path.join(admin, "gitdir"));
  const common = readWorktreeGitMetadata(path.join(admin, "commondir"));
  if (!back || !common || await realpath(path.resolve(admin, back)) !== link ||
    await realpath(path.resolve(admin, common)) !== path.dirname(path.dirname(admin)) ||
    path.basename(path.dirname(admin)) !== "worktrees") throw new Error("Unknown worktree");
  return !within(root, admin);
}

async function inspectRepository(root: string, name: string, modules: string | undefined, signal: AbortSignal) {
  const cwd = path.join(root, name);
  if (!within(root, cwd) || await realpath(cwd) !== cwd) throw new Error("Checkout moved");
  const shared = await sharedOutside(root, cwd, modules);
  const git = async (...args: string[]) => {
    const { stdout, stderr } = await runGitRead(cwd, args, { signal });
    if (stderr) throw new Error("Incomplete repository inspection");
    return stdout;
  };
  if ((await git("rev-parse", "--show-toplevel")).trimEnd() !== cwd) throw new Error("Unknown checkout");
  const rows = (await git("status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=all")).split("\0");
  const unborn = rows.includes("# branch.oid (initial)");
  const files = rows.filter(row => row && !row.startsWith("# ") && !(row.startsWith("? ") && row.endsWith("/"))).length;
  let commits = 0;
  if (!shared) {
    const safe: string[] = [];
    for (const remote of (await git("remote")).split("\n").filter(Boolean)) {
      if (!/^[\w.][\w./-]*$/.test(remote)) continue;
      const url = (await git("remote", "get-url", "--all", remote)).trimEnd();
      if (await outside(root, cwd, url)) safe.push("--remotes=" + remote);
    }
    // --all includes detached HEAD, other branches and refs/stash. A remote in the
    // directory being removed cannot protect any of them.
    commits = Number(await git("rev-list", "--count", "--all", "--not", ...safe));
    if (!Number.isSafeInteger(commits) || commits < 0) throw new Error("Unknown commit count");
  }
  return { files, commits, unborn };
}

type Risk = { files?: number; commits?: number; unchecked?: boolean; unreadable?: boolean; unborn?: boolean };

/** Spend one budget across discovery, probes and rechecks, never a fresh timeout per repository. */
export class ArchiveInspection {
  constructor(private remaining = 8_000) {}

  async check(ws: Workspace, opts: ArchiveOptions, include?: () => Promise<string[]>) {
    const started = performance.now(), controller = new AbortController(), { signal } = controller;
    const risks = new Map<string, Risk>(), pending = new Set<string>();
    const ordinary = new Set<string>();
    const rootName = path.basename(ws.path);
    let readingFiles = true;
    const unknown = (name: string) => risks.set(name, { ...risks.get(name), unchecked: true });
    const scan = async () => {
      const root = await realpath(ws.path), modules = checkoutOf(root)?.modules;
      const seen = new Set<string>();
      const visit = async (names: string[], required = false) => {
        const fresh = names.filter(name => !seen.has(name) && !name.split("/").includes("node_modules"));
        for (const name of fresh) { seen.add(name); pending.add(name); }
        await mapBounded(fresh, 4, async name => {
          signal.throwIfAborted();
          try {
            const result = await inspectRepository(root, name, modules, signal);
            if (result.files || result.commits) risks.set(name, result);
            else if (result.unborn) risks.set(name, { unborn: true, unchecked: true });
            else if (required) unknown(name);
            signal.throwIfAborted();
            const children = repositoryNames(await otherEntries(path.join(root, name), "archive", signal));
            if (children.length) await visit(children.map(child => name + "/" + child));
          } catch { unknown(name); }
          pending.delete(name);
        });
      };
      const read = async (...args: string[]) => {
        const { stdout, stderr } = await runGitRead(root, args, { signal, maxBufferBytes: 256 * 1024 * 1024 });
        if (stderr) unknown(rootName);
        return stdout.split("\0").filter(Boolean);
      };
      const submodules = async () => {
        const [status, unseen, own] = await Promise.all([
          read("status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=no", "--ignore-submodules=none"),
          unseenSubmodules(root, signal), submodulesWithOwnCommits(root, () => allChangesFloor(ws), signal),
        ]);
        await visit([...new Set([...changedSubmodules(status.join("\0")), ...unseen, ...own])], true);
      };
      // Start probing each listing as it arrives. A slow include pattern must
      // not cost us the names and counts of repositories already found.
      const visible = otherEntries(root, "visible", signal);
      const checkFiles = async () => {
        const [entries, modified, staged, included] = await Promise.all([
          visible,
          read("ls-files", "-m", "-z"),
          read("diff", "--cached", "--name-only", "--diff-filter=ACMRT", "--ignore-submodules=all", "-z"),
          include?.() ?? [],
        ]);
        signal.throwIfAborted();
        for (const list of [entries, modified, staged]) for (const name of list) ordinary.add(name);
        const files = new Set([...ordinary, ...included]);
        await mapBounded([...files].filter(file => !file.endsWith("/")), 16, async name => {
          signal.throwIfAborted();
          const file = path.resolve(root, name);
          if (!within(root, file)) throw new Error("Invalid archive path");
          try {
            const stat = await lstat(file);
            if (!stat.isFile()) return;
            if (!(stat.mode & 0o444)) risks.set(name, { unreadable: true });
            else await access(file, constants.R_OK);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") risks.set(name, { unreadable: true });
          }
        });
        readingFiles = false;
      };
      const ignored = async () => {
        const entries = await read("ls-files", "-o", "-i", "--directory", "--exclude-standard", "-z");
        const folders = entries.filter(entry => entry.endsWith("/") && !entry.split("/").includes("node_modules"));
        for (const folder of folders) pending.add(folder.slice(0, -1));
        await mapBounded(folders, 3, async folder => {
          signal.throwIfAborted();
          const name = folder.slice(0, -1);
          try {
            const entries = await otherEntries(root, "archive", signal, name);
            pending.delete(name);
            await visit(repositoryNames(entries));
          } catch { unknown(name); }
        });
      };
      const tasks = [submodules(), visible.then(entries => visit(repositoryNames(entries))), checkFiles(), ignored()];
      await Promise.all(tasks.map(task => task.catch(() => unknown(rootName))));
    };
    const timeout = setTimeout(() => controller.abort(), Math.max(1, Math.min(2_000, this.remaining)));
    try {
      await Promise.race([scan().catch(() => unknown(rootName)),
        new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))]);
      if (signal.aborted) {
        if (readingFiles || !pending.size) unknown(rootName);
        for (const name of pending) unknown(name);
      }
    } finally {
      clearTimeout(timeout);
      this.remaining -= performance.now() - started;
    }
    const priority = (name: string) => risks.get(name)?.unreadable ? 2 : risks.get(name)?.unchecked ? 1 : 0;
    const names = [...risks.keys()].sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));
    if (names.length && opts.mergedPullRequest) throw new GitError({ code: "VALIDATION_FAILED", message: "Workspace has unpublished or uncommitted changes." });
    if (names.some(name => !opts.confirmedSubmodules?.includes(name))) {
      const archiveLoss: ArchiveLoss = { files: 0, commits: 0, unchecked: 0, unreadable: 0 };
      for (const risk of risks.values()) {
        archiveLoss.files += risk.files ?? 0;
        archiveLoss.commits += risk.commits ?? 0;
        if (risk.unchecked) archiveLoss.unchecked++;
        if (risk.unreadable) archiveLoss.unreadable++;
      }
      throw new GitError({ code: "VALIDATION_FAILED", message: "An archive may lose work in this workspace.",
        context: { unsavedSubmodules: names, archiveLoss } });
    }
    // Naming an ignored file in a regular add, even as an exclusion, makes Git
    // refuse the entire operation. Exclude it only from the forced add.
    const omitForcedPaths = names.filter(name => risks.get(name)?.unreadable || risks.get(name)?.unborn);
    const omitPaths = omitForcedPaths.filter(name => ordinary.has(name) || ordinary.has(name + "/"));
    return { omitPaths, omitForcedPaths };
  }
}
