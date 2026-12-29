import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ArchiveLoss } from "@zeros/protocol/remote-archive";
import { mapBounded } from "./bounded-parallel";
import { allChangesFloor } from "./diff";
import { GitError } from "./errors";
import { runGitRead } from "./git-exec";
import { checkoutOf } from "./git-programs";
import { archiveDirectory, otherEntries, repositoryNames } from "./nested-repositories";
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
async function history(root: string, cwd: string, modules: string | undefined) {
  const link = path.join(cwd, ".git"), stat = await lstat(link);
  if (stat.isDirectory()) return link;
  const target = stat.isFile() && /^gitdir: (.+)$/.exec(readWorktreeGitMetadata(link) ?? "")?.[1];
  if (!target) throw new Error("Unknown checkout");
  const admin = await realpath(path.resolve(cwd, target));
  if (modules && within(modules, admin)) return admin;
  const back = readWorktreeGitMetadata(path.join(admin, "gitdir"));
  const common = readWorktreeGitMetadata(path.join(admin, "commondir"));
  if (!back || !common || await realpath(path.resolve(admin, back)) !== link ||
    await realpath(path.resolve(admin, common)) !== path.dirname(path.dirname(admin)) ||
    path.basename(path.dirname(admin)) !== "worktrees") throw new Error("Unknown worktree");
  return within(root, admin) ? path.dirname(path.dirname(admin)) : null;
}

export function sameArchiveCheckout(reported: string, cwd: string, platform: NodeJS.Platform): boolean {
  // Git for Windows reports forward slashes. On POSIX a backslash belongs to the name.
  return (platform === "win32" ? reported.replaceAll("/", "\\") : reported) === cwd;
}

async function inspectRepository(root: string, name: string, modules: string | undefined, signal: AbortSignal) {
  const cwd = path.join(root, name);
  if (!within(root, cwd) || await realpath(cwd) !== cwd) throw new Error("Checkout moved");
  const common = await history(root, cwd, modules);
  const git = async (...args: string[]) => {
    const { stdout, stderr } = await runGitRead(cwd, args, { signal });
    if (stderr) throw new Error("Incomplete repository inspection");
    return stdout;
  };
  if (!sameArchiveCheckout((await git("rev-parse", "--show-toplevel")).trimEnd(), cwd, process.platform)) throw new Error("Unknown checkout");
  const rows = (await git("status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=all")).split("\0");
  const unborn = rows.includes("# branch.oid (initial)");
  const files = rows.filter(row => row && !row.startsWith("# ") && !(row.startsWith("? ") && row.endsWith("/"))).length;
  let commits = 0;
  if (common) {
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
  return { files, commits, unborn, common };
}

type Risk = { files?: number; commits?: number; unchecked?: boolean; unreadable?: boolean; common?: string | null };

/** Spend one budget across discovery, probes and rechecks, never a fresh timeout per repository. */
export class ArchiveInspection {
  private approved?: ArchiveLoss;
  // Retain discovery only. Recount even clean repositories after a script or watcher shutdown.
  private found?: { top: Set<string>; repositories: Set<string>; ordinary: Set<string>; hasEnv: boolean };
  constructor(private remaining = 8_000, prior?: ArchiveInspection) { this.found = prior?.found; }

  async check(ws: Workspace, opts: ArchiveOptions, include?: (hasEnv: boolean) => Promise<string[]>, afterScript = false) {
    const started = performance.now(), controller = new AbortController(), { signal } = controller;
    const risks = new Map<string, Risk>(), pending = new Set<string>();
    const ordinary = new Set<string>(), unborn = new Set<string>();
    const rootName = path.basename(ws.path);
    const prior = this.found;
    let hasEnv = prior?.hasEnv ?? false;
    const top = new Set<string>(), seen = new Set<string>();
    let readingFiles = true;
    const unknown = (name: string) => risks.set(name, { ...risks.get(name), unchecked: true });
    const scan = async () => {
      const root = await realpath(ws.path), modules = checkoutOf(root)?.modules;
      const visit = async (names: string[]) => {
        const fresh = [...new Set(names)].filter(name => !seen.has(name) && !name.split("/").includes("node_modules"));
        for (const name of fresh) { seen.add(name); pending.add(name); }
        await mapBounded(fresh, 4, async name => {
          signal.throwIfAborted();
          try {
            const result = await inspectRepository(root, name, modules, signal);
            if (result.files || result.commits) risks.set(name, result);
            if (result.unborn) unborn.add(name);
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
        if (opts.mergedPullRequest) for (const name of await unseenSubmodules(root, signal)) unknown(name);
        await visit(await submodulesWithOwnCommits(root, () => allChangesFloor(ws), signal));
      };
      // Start probing each listing as it arrives. A slow include pattern must
      // not cost us the names and counts of repositories already found.
      const known = !afterScript && prior;
      const visible = known ? Promise.resolve([...known.ordinary]) : otherEntries(root, "visible", signal);
      const checkFiles = async () => {
        const [entries, modified, staged, included] = await Promise.all([
          visible,
          known ? [] : read("diff-files", "--name-only", "--no-renames", "--ignore-submodules=all", "-z"),
          known ? [] : read("diff", "--cached", "--name-only", "--diff-filter=ACMRT", "--ignore-submodules=all", "-z"),
          include ? walk.then(() => include(hasEnv)) : [],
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
      const directories = async () => {
        let folders = [""];
        while (folders.length) {
          const next: string[] = [];
          await mapBounded(folders, 8, async name => {
            signal.throwIfAborted();
            if (name) pending.add(name);
            try {
              const { repository, children, hasEnv: env } = await archiveDirectory(root, name);
              hasEnv ||= env;
              signal.throwIfAborted();
              for (const child of children) {
                if (!name) {
                  top.add(child);
                  if (prior?.top.has(child)) continue;
                }
                next.push(child);
              }
              if (name && repository) await visit([name]);
            } catch { unknown(name || rootName); }
            finally { pending.delete(name); }
          });
          folders = next;
        }
      };
      const walk = directories();
      const tasks = [checkFiles(), walk];
      if (prior) tasks.push(visit([...prior.repositories]));
      else tasks.push(submodules(), visible.then(entries => visit(repositoryNames(entries))));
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
    // rev-list --all includes every linked checkout. Attribute the shared history once.
    const counted = new Set<string>();
    for (const [name, risk] of [...risks].sort(([a], [b]) => a.localeCompare(b))) {
      if (!risk.commits || !risk.common) continue;
      if (counted.has(risk.common)) {
        risk.commits = 0;
        if (!risk.files && !risk.unchecked) risks.delete(name);
      }
      counted.add(risk.common);
    }
    const priority = (name: string) => risks.get(name)?.unreadable ? 2 : risks.get(name)?.unchecked ? 1 : 0;
    const names = [...risks.keys()].sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));
    if (names.length && opts.mergedPullRequest) throw new GitError({ code: "VALIDATION_FAILED", message: "Workspace has unpublished or uncommitted changes." });
    const archiveLoss: ArchiveLoss = { files: 0, commits: 0, unchecked: 0, unreadable: 0 };
    for (const risk of risks.values()) {
      archiveLoss.files += risk.files ?? 0;
      archiveLoss.commits += risk.commits ?? 0;
      if (risk.unchecked) archiveLoss.unchecked++;
      if (risk.unreadable) archiveLoss.unreadable++;
    }
    const approved = this.approved ??= opts.confirmedLoss ?? archiveLoss;
    if (names.some(name => !opts.confirmedSubmodules?.includes(name)) ||
        archiveLoss.files > approved.files || archiveLoss.commits > approved.commits ||
        archiveLoss.unchecked > approved.unchecked || archiveLoss.unreadable > approved.unreadable) {
      throw new GitError({ code: "VALIDATION_FAILED", message: "An archive may lose work in this workspace.",
        context: { unsavedSubmodules: names, archiveLoss } });
    }
    // Naming an ignored file in a regular add, even as an exclusion, makes Git
    // refuse the entire operation. Exclude it only from the forced add.
    const omitForcedPaths = [...unborn, ...names.filter(name => risks.get(name)?.unreadable)];
    const omitPaths = omitForcedPaths.filter(name => ordinary.has(name) || ordinary.has(name + "/"));
    if (!signal.aborted && !archiveLoss.unchecked) {
      this.found = { top, repositories: seen, ordinary, hasEnv };
    }
    return { omitPaths, omitForcedPaths };
  }
}
