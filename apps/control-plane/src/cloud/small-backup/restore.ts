import { closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, mkdtempSync, openSync, renameSync,
  rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { withParent } from "./files.js";
import { drive, privateFile, type Repository, type SmallBackup, type Tree } from "./format.js";
import { olderParts, olderProjectFiles } from "./retention.js";
import { check, git } from "./git.js";

type Restored = { root: string; olderUnavailable: boolean; olderMadeAt?: number; trees: Map<string, { tree: Tree; save: SmallBackup }> };

async function clean(root: string) {
  const status = await git(root)(["status", "--porcelain", "-z", "--untracked-files=all", "--ignored"]);
  check(!status.length);
}

// Recovery targets a clean, disposable checkout. Stored bytes must first
// pass openArchive on the machine.
export async function restoreBranches(save: SmallBackup, id: string, root: string, older?: SmallBackup): Promise<Restored> {
  await clean(root);
  const repo = save.repositories.find(r => r.id === id);
  const extra = older && olderParts(save, older, id);
  check((repo || extra) && save.version === 2);
  const trees: Restored["trees"] = repo ? await install(save, repo, root, "") : new Map();
  if (older && extra) {
    try {
      for (const [name, tree] of await install(older, extra, root, "older-")) trees.set(name, tree);
      return { root, trees, olderUnavailable: false, olderMadeAt: older.madeAt };
    } catch { return { root, trees, olderUnavailable: true }; }
  }
  return { root, trees, olderUnavailable: false };
}

async function install(save: SmallBackup, repo: Repository, root: string, prefix: string) {
  const run = git(root);
  for (const base of repo.bases) await run(["cat-file", "-e", base + "^{commit}"]);
  for (const hash of repo.objects) {
    const payload = save.data.get(hash);
    check(payload);
    const actual = await run(["hash-object", "-w", "-t", payload.type, "--stdin"], payload.bytes);
    check(actual.toString().trim() === hash);
  }
  const existing = (await run(["for-each-ref", "--format=%(refname)"])).toString().trimEnd().split("\n");
  check(!repo.stashes.length || !existing.includes("refs/stash"));
  const updates: string[] = [];
  function branch(name: string, head: string) {
    const stem = "recovered/" + prefix + name.replaceAll("/", "-");
    let candidate = stem;
    for (let i = 2; existing.includes("refs/heads/" + candidate); i++) candidate = stem + "-" + i;
    existing.push("refs/heads/" + candidate);
    updates.push("create refs/heads/" + candidate + " " + head);
    return candidate;
  }

  const trees: Restored["trees"] = new Map();
  for (const tree of repo.trees) {
    trees.set(branch(tree.name, tree.head), { tree, save });
    if (tree.original) branch(tree.name + "-original", tree.original);
  }
  for (const [name, head] of repo.branches) {
    if (!repo.trees.some(t => t.name === name && t.head === head)) branch(name, head);
  }
  if (updates.length) await run(["update-ref", "--stdin"], updates.join("\n") + "\n");
  for (const hash of [...repo.stashes].reverse()) {
    await run(["update-ref", "--create-reflog", "-m", "recovered", "refs/stash", hash]);
  }
  return trees;
}

// Hold the old checkout entry beside its destination until its identity is
// confirmed. If another writer supplied it, put it back without overwriting
// any later arrival. A collision leaves the held entry intact.
function removeCheckoutEntry(target: string) {
  const prior = lstatSync(target, { throwIfNoEntry: false, bigint: true });
  if (!prior) return;
  check(prior.isSymbolicLink() || (prior.isFile() && prior.nlink === 1n));
  const directory = mkdtempSync(dirname(target) + "/.zeros-restore-");
  const held = directory + "/entry";
  try {
    renameSync(target, held);
    const moved = lstatSync(held, { bigint: true });
    const same = prior.dev === moved.dev && prior.ino === moved.ino && prior.birthtimeNs === moved.birthtimeNs &&
      prior.mtimeNs === moved.mtimeNs && prior.size === moved.size && prior.mode === moved.mode && prior.nlink === moved.nlink;
    if (!same) linkSync(held, target);
    unlinkSync(held);
    check(same);
  } finally { rmdirSync(directory); }
}

// Both the bytes and the final mode belong to this one exclusive open.
function createFile(target: string, bytes: Buffer, mode: number) {
  const fd = openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600);
  try {
    writeFileSync(fd, bytes);
    fchmodSync(fd, mode);
    const written = fstatSync(fd, { bigint: true }), current = lstatSync(target, { bigint: true });
    check(written.nlink === 1n && written.dev === current.dev && written.ino === current.ino);
  } finally { closeSync(fd); }
}

// Keep uncommitted files out of branch history. Materialize only the selected
// tree, preserving separate index and working versions of the same path.
export async function restoreEdits({ root, trees }: Restored, branch: string) {
  const saved = trees.get(branch);
  check(saved);
  const { tree, save } = saved;
  const run = git(root);
  await clean(root);
  check((await run(["rev-parse", "--verify", "refs/heads/" + branch])).toString().trim() === tree.head);
  await run(["switch", "--no-guess", branch]);
  const index: string[] = [];
  for (const { path, index: entries } of tree.edits) {
    if (!entries) continue;
    index.push("0 " + "0".repeat(tree.head.length) + "\t" + path + "\0");
    for (const { mode, oid, stage } of entries) index.push(mode + " " + oid + " " + stage + "\t" + path + "\0");
  }
  if (index.length) await run(["update-index", "-z", "--index-info"], index.join(""));
  for (const { path, file } of linksLast(tree.edits, e => e.file?.kind)) {
    check(!drive(path));
    restoreFile(root, path, !!file, target => {
      removeCheckoutEntry(target);
      if (!file) return;
      const payload = save.data.get(file.oid);
      check(payload && payload.type === "blob");
      if (file.kind === "link") return symlinkSync(payload.bytes, target);
      createFile(target, payload.bytes, privateFile(path) ? 0o600 : file.mode);
    });
  }
}

// Filesystem exceptions include the private path, even for a routine collision.
function restoreFile(root: string, path: string, create: boolean, visit: (file: string) => void) {
  try { withParent(root, path, create, visit); }
  catch { throw new Error("backup_restore_failed"); }
}

function linksLast<T>(entries: T[], kind: (entry: T) => string | undefined) {
  return [...entries.filter(e => kind(e) !== "link"), ...entries.filter(e => kind(e) === "link")];
}

export async function restoreProjectFiles(save: SmallBackup, root: string, older?: SmallBackup) {
  const files = older ? olderProjectFiles(save, older) : save.project;
  for (const { path, oid, kind } of linksLast(files, p => p.kind)) {
    const payload = (older ?? save).data.get(oid);
    check(payload?.type === "blob" && privateFile(path) && !drive(path));
    restoreFile(root, path, true, target => kind === "link" ? symlinkSync(payload.bytes, target) : createFile(target, payload.bytes, 0o600));
  }
  if (files.length) return (older ?? save).madeAt;
}
