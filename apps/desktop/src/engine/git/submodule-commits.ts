import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { runFile, runGitRead } from "./git-exec";
import { checkoutOf } from "./git-programs";

/** Every submodule's data below a Git folder's `modules`, also of those that the current commit doesn't name. A
 * submodule's name may hold a slash. */
async function dataFolders(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return (await Promise.all(entries.filter(entry => entry.isDirectory()).map(async entry => {
    const child = path.join(folder, entry.name);
    return await lstat(path.join(child, "HEAD")).then(stat => stat.isFile(), () => false) ? [child] : dataFolders(child);
  }))).flat();
}

/** Submodules with commits or stashes that exist nowhere else. They lie in the checkout's own Git folder and go with it.
 * `start` finds the commit the workspace began at: what it names for submodules was fetched, and isn't the person's own. */
export async function submodulesWithOwnCommits(checkout: string, start: () => Promise<string>, signal?: AbortSignal): Promise<string[]> {
  const found = checkoutOf(checkout), folders = found ? await dataFolders(found.modules) : [];
  if (!found || !folders.length) return [];
  const root = await realpath(found.root);
  // The data is named directly. --work-tree: without it Git stops when the submodule's own folder has gone.
  const git = (data: string, ...args: string[]) => runFile("git", ["--git-dir=" + data, "--work-tree=" + data, ...args],
    { cwd: data, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, signal, timeoutMs: 30_000, maxBufferBytes: 256 * 1024 * 1024 }).then(result => result.stdout);
  const named = (listing: string) => listing.split("\0").flatMap(row => /^160000 commit ([0-9a-f]+)\t/.exec(row)?.[1] ?? []);
  const own: string[] = [];
  const look = async (data: string, fetched: string[]): Promise<void> => {
    const nested = await dataFolders(path.join(data, "modules"));
    let inner: string[] = [], keeps = true;
    try {
      keeps = !!(await git(data, "rev-list", "--max-count=1", "--ignore-missing", "--exclude=refs/tags/*", "--all", "--not", "--remotes", ...fetched)).trim();
      // A commit that was never fetched names nothing here.
      if (nested.length) inner = (await Promise.all(fetched.map(commit => git(data, "ls-tree", "-r", "-z", commit).then(named, () => [])))).flat();
    } catch { /* What can't be read may hold some. */ }
    if (keeps) {
      const place = await git(data, "config", "--file", path.join(data, "config"), "core.worktree").then(value => path.resolve(data, value.trim()), () => data);
      const shown = path.relative(root, place);
      own.push(shown && !shown.startsWith("..") && !path.isAbsolute(shown) && place !== data ? shown.split(path.sep).join("/") : path.relative(found.modules, data).split(path.sep).join("/"));
    }
    for (const folder of nested) await look(folder, inner);
  };
  const listed = await runGitRead(checkout, ["ls-tree", "-r", "-z", await start()], { signal, timeoutMs: 30_000, maxBufferBytes: 256 * 1024 * 1024 });
  for (const data of folders) await look(data, named(listed.stdout));
  return own.sort();
}
