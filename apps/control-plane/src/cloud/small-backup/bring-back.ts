import { existsSync, lstatSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { appendFile, mkdir, readFile as readText, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { inspectFile, readFile, withParent } from "./files.js";
import { privateFile, type Edit, type Repository, type SmallBackup, type Tree } from "./format.js";
import { check, git, paths, type Git } from "./git.js";
import { createFile, linksLast, restoreFile, writeEdits, writeObjects } from "./restore.js";
import { olderParts, olderProjectFiles } from "./retention.js";

export type RestorePlan = { sources: { id: string; root: string; branch: string }[]; projectRoot?: string; inPlace: boolean };
// How the work lies now, not what this run did. A run after an interrupted one
// creates nothing twice and still says that something lies beside.
export type Restored = { placed: number; beside: number; failed: number };
type Outcome = "same" | "placed" | "beside";
type Data = SmallBackup["data"];
type PrivateFile = { path: string; oid: string; kind: "file" | "link" };

const FOLDER = ".context/recovered/";
const SETUP = ".git/zeros-setup-required";
const label = (name: string) => name.replaceAll("/", "-");

// Puts a save onto a machine that was built again, before its worker starts.
// Whatever GitHub or an earlier backup put there stays exactly as it is. Only an
// untouched checkout takes the workspace's own branch and its edits in place.
// Everything else lands beside it: commits as the branch recovered/<name>,
// edits as a stash of that name and private files under .context/recovered.
// One part that can't come back never takes the others with it.
export async function bringBack({ latest, older }: { latest: SmallBackup; older?: SmallBackup }, plan: RestorePlan, signal?: AbortSignal): Promise<Restored> {
  const result: Restored = { placed: 0, beside: 0, failed: 0 };
  async function part(run: () => Outcome | Promise<Outcome>) {
    try {
      signal?.throwIfAborted();
      const outcome = await run();
      if (outcome !== "same") result[outcome]++;
    } catch { result.failed++; }
  }
  const { projectRoot, inPlace } = plan;
  if (projectRoot) {
    await part(() => privateFiles(projectRoot, "project", latest.project, latest.data, inPlace));
    if (older) await part(() => privateFiles(projectRoot, "older-project", olderProjectFiles(latest, older), older.data, false));
  }
  for (const source of plan.sources) {
    const saved = latest.repositories.find(repo => repo.id === source.id);
    if (saved) await part(() => checkout(latest, saved, source, "", inPlace, part, signal));
    const extra = older && olderParts(latest, older, source.id);
    if (older && extra) await part(() => checkout(older, extra, source, "older-", false, part, signal));
  }
  return result;
}

async function checkout(save: SmallBackup, repo: Repository, { root, branch }: RestorePlan["sources"][number], prefix: string, inPlace: boolean,
  part: (run: () => Promise<Outcome>) => Promise<void>, signal?: AbortSignal): Promise<Outcome> {
  const run = git(root, signal);
  // A missing checkout must not become the repository of a folder above it.
  check((await run(["rev-parse", "--show-toplevel"])).toString() === root + "\n");
  await writeObjects(run, repo, [...repo.objects, ...repo.trees.flatMap(tree => tree.edits.flatMap(edit => edit.file ? [edit.file.oid] : []))], save.data);
  // Decide what's missing before anything moves, or a branch that comes back could hide another one's name.
  const missing = new Set<string>();
  for (const head of new Set([...repo.branches.map(([, head]) => head), ...repo.trees.flatMap(tree => [tree.head, ...(tree.original ? [tree.original] : [])])])) {
    if (!await published(run, head)) missing.add(head);
  }
  for (const tree of repo.trees) await part(async () => {
    const { shared, hidden } = await split(run, tree);
    const main = !!tree.main && !prefix;
    let outcome: Outcome = "same";
    if (!(main && await ancestor(run, tree.head, "HEAD") && shared.every(edit => holds(root, edit.path, edit.file, save.data)))) {
      const own = inPlace && main && tree.name === branch && !flattened(save, repo, tree) && await takeBranch(run, root, tree, shared, save.data);
      outcome = own ? "placed" : await beside(run, root, prefix + tree.name, tree, shared, missing, save.data, signal);
    }
    if (tree.original && missing.has(tree.original)) {
      await recoveredBranch(run, prefix + tree.name + "-original", tree.original);
      outcome = "beside";
    }
    if (hidden.length) {
      await keepOutOfGit(run, root);
      const files = privateFiles(root, label(prefix + tree.name), hidden, save.data, inPlace && main, existsSync(join(root, SETUP)));
      if (outcome === "same" || files === "beside") outcome = files === "same" ? outcome : files;
    }
    return outcome;
  });
  for (const [name, head] of repo.branches) {
    if (missing.has(head) && !repo.trees.some(tree => tree.head === head && tree.name === name)) await part(async () => {
      await recoveredBranch(run, prefix + name, head);
      return "beside";
    });
  }
  if (!repo.stashes.length) return "same";
  const present = await stashes(run);
  const lost = repo.stashes.filter(hash => !present.includes(hash)).reverse();
  for (const hash of lost) await run(["stash", "store", "-m", "recovered", hash]);
  return lost.length ? "beside" : "same";
}

const succeeds = (result: Promise<unknown>) => result.then(() => true, () => false);
const ancestor = (run: Git, older: string, newer: string) => succeeds(run(["merge-base", "--is-ancestor", older, newer]));
// Another ref than ours already leads to it.
const published = async (run: Git, head: string) =>
  !(await run(["rev-list", "-1", head, "--not", "--exclude=recovered/*", "--branches", "--remotes", "--tags"])).length;
const stashes = async (run: Git) => await succeeds(run(["rev-parse", "--verify", "--quiet", "refs/stash"]))
  ? (await run(["log", "-g", "--format=%H", "refs/stash"])).toString().trimEnd().split("\n") : [];
// Its commits didn't fit, so their content was saved as edits on an earlier commit.
const flattened = (save: SmallBackup, repo: Repository, tree: Tree) =>
  save.omitted.some(o => o.repository === repo.id && o.tree === tree.name && !o.path && o.reason === "history");

// A private file that Git doesn't know never goes into a Git object, not even
// a stash. A submodule's pointer has no file of its own to write.
async function split(run: Git, tree: Tree) {
  const known = new Map((await run(["ls-tree", "-r", "-z", tree.head])).toString().split("\0").filter(Boolean)
    .map(line => [line.slice(line.indexOf("\t") + 1), line.slice(0, 6)] as const));
  const shared: Edit[] = [], hidden: PrivateFile[] = [];
  for (const edit of tree.edits) {
    if (privateFile(edit.path) && !edit.index && !known.has(edit.path)) {
      if (edit.file) hidden.push({ path: edit.path, oid: edit.file.oid, kind: edit.file.kind });
    } else if (known.get(edit.path) !== "160000" && !edit.index?.some(entry => entry.mode === "160000")) shared.push(edit);
  }
  return { shared, hidden };
}

function vacant(root: string, path: string) {
  return withParent(root, path, false, file => !lstatSync(file, { throwIfNoEntry: false })) ?? true;
}

const folder = (root: string, path: string) =>
  withParent(root, path, false, file => lstatSync(file, { throwIfNoEntry: false })?.isDirectory());

function holds(root: string, path: string, file: Edit["file"] | PrivateFile, data: Data) {
  try {
    if (!file) return vacant(root, path);
    const now = inspectFile(root, path);
    const bytes = data.get(file.oid)?.bytes;
    if (typeof now !== "object" || !bytes || now.kind !== file.kind || now.size !== BigInt(bytes.length)) return false;
    if ("mode" in file && file.kind === "file" && !(file.mode & 0o111) !== !(now.mode & 0o111)) return false;
    return readFile(root, path, now).equals(bytes);
  } catch { return false; }
}

// Only when nobody could have worked there: no change of any kind, a branch
// that the save simply continues and no ignored file where a saved one goes.
// If writing fails after all, the caller still puts everything beside it.
async function takeBranch(run: Git, root: string, tree: Tree, edits: Edit[], data: Data) {
  if ((await run(["status", "--porcelain", "-z", "--untracked-files=all"])).length || !await published(run, "HEAD")) return false;
  const exists = await succeeds(run(["rev-parse", "--verify", "--quiet", "refs/heads/" + tree.name]));
  if (exists && !await ancestor(run, "refs/heads/" + tree.name, tree.head)) return false;
  const known = new Set(paths(await run(["ls-files", "-z"])));
  for (const { path, file } of edits) {
    if (!file || known.has(path) || holds(root, path, file, data) || vacant(root, path)) continue;
    // A saved file may take a folder's place once nothing but deleted files is in there.
    if (!folder(root, path) || (await run(["--literal-pathspecs", "ls-files", "--others", "-z", "--", path])).length) return false;
  }
  return succeeds((async () => {
    if (exists) {
      await run(["switch", "--no-guess", "--no-overwrite-ignore", tree.name]);
      await run(["merge", "--ff-only", "--no-overwrite-ignore", tree.head]);
    } else {
      // The worker runs setup for a branch it creates. This one is there before it looks.
      await writeFile(join(root, SETUP), "");
      await run(["switch", "--no-track", "--no-overwrite-ignore", "-c", tree.name, tree.head]);
    }
    await writeEdits(run, root, { ...tree, edits }, data);
  })());
}

async function recoveredBranch(run: Git, name: string, head: string) {
  for (let i = 1; i < 100; i++) {
    const branch = "recovered/" + label(name) + (i > 1 ? "-" + i : "");
    const there = await run(["rev-parse", "--verify", "--quiet", "refs/heads/" + branch]).then(out => out.toString().trim(), () => "");
    if (there === head) return branch;
    if (there) continue;
    await run(["update-ref", "refs/heads/" + branch, head, "0".repeat(head.length)]);
    return branch;
  }
  throw new Error("backup_restore_failed");
}

// A stash keeps staged and unstaged versions apart and Git can open it anywhere,
// without a second working folder and without touching this one.
async function beside(run: Git, root: string, name: string, tree: Tree, edits: Edit[], missing: Set<string>, data: Data, signal?: AbortSignal): Promise<Outcome> {
  if (!edits.length && !missing.has(tree.head)) return "same";
  const branch = await recoveredBranch(run, name, tree.head);
  if (!edits.length) return "beside";
  const temporary = mkdtempSync(join(tmpdir(), "zeros-restore-"));
  try {
    const scratch = git(root, signal, join(temporary, "index"));
    const none = "0".repeat(tree.head.length);
    const remove = (path: string) => `0 ${none}\t${path}\0`;
    const update = async (lines: string[]) => { if (lines.length) await scratch(["update-index", "-z", "--replace", "--index-info"], lines.join("")); };
    const written = async () => (await scratch(["write-tree"])).toString().trim();
    const working = ({ path, file }: Edit) => {
      if (!file) return remove(path);
      check(data.get(file.oid)?.type === "blob");
      return `${file.kind === "link" ? "120000" : file.mode & 0o100 ? "100755" : "100644"} ${file.oid} 0\t${path}\0`;
    };
    // Dates and names are fixed, so a second run finds the same stash again.
    const commit = async (content: string, parents: string[], message: string) => {
      const who = `Zeros <zeros@localhost> ${Math.floor(Number(await run(["show", "-s", "--format=%ct", tree.head])))} +0000`;
      const text = [`tree ${content}`, ...parents.map(parent => "parent " + parent), "author " + who, "committer " + who, "", message, ""].join("\n");
      return (await run(["hash-object", "-t", "commit", "-w", "--stdin"], text)).toString().trim();
    };
    await scratch(["read-tree", tree.head]);
    // An open conflict has no single staged version. The working copy keeps every byte of it.
    const staged = edits.filter(edit => edit.index?.every(entry => entry.stage === 0));
    await update([...staged.map(edit => remove(edit.path)), ...staged.flatMap(({ path, index }) => index!.map(entry => `${entry.mode} ${entry.oid} 0\t${path}\0`))]);
    const index = await written();
    const known = new Set(paths(await scratch(["ls-files", "-z"])));
    const fresh = edits.filter(edit => edit.file && !known.has(edit.path)), changed = edits.filter(edit => !fresh.includes(edit));
    await update([...changed.filter(edit => !edit.file), ...changed.filter(edit => edit.file)].map(working));
    const files = await written();
    const parents = [tree.head, await commit(index, [tree.head], "index on " + branch)];
    if (fresh.length) {
      await scratch(["read-tree", "--empty"]);
      await update(fresh.map(working));
      parents.push(await commit(await written(), [], "untracked files on " + branch));
    }
    const stash = await commit(files, parents, branch);
    if (!(await stashes(run)).includes(stash)) await run(["stash", "store", "-m", branch, stash]);
    return "beside";
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

// The recovered copies can hold secrets, and not every repository ignores .context.
async function keepOutOfGit(run: Git, root: string) {
  if (await succeeds(run(["check-ignore", "--quiet", "--no-index", FOLDER + "file"]))) return;
  const file = resolve(root, (await run(["rev-parse", "--git-path", "info/exclude"])).toString().trimEnd());
  await mkdir(dirname(file), { recursive: true });
  const current = await readText(file, "utf8").catch(() => "");
  await appendFile(file, `${current && !current.endsWith("\n") ? "\n" : ""}/${FOLDER}\n`);
}

function privateFiles(root: string, name: string, files: PrivateFile[], data: Data, inPlace: boolean, setupWaits = false): Outcome {
  let outcome: Outcome = "same";
  const put = (path: string, file: PrivateFile) => {
    const payload = data.get(file.oid);
    check(payload?.type === "blob");
    restoreFile(root, path, true, target => file.kind === "link" ? symlinkSync(payload.bytes, target) : createFile(target, payload.bytes, 0o600));
  };
  for (const file of linksLast(files, entry => entry.kind)) {
    if (holds(root, file.path, file, data)) continue;
    if (inPlace && vacant(root, file.path)) {
      put(file.path, file);
      if (outcome === "same") outcome = "placed";
      // Setup scripts often write the environment file from an example, so a copy lies beside it.
      if (!setupWaits || file.path.startsWith(".context/")) continue;
    }
    for (let i = 1; ; i++) {
      check(i < 100);
      const path = FOLDER + name + (i > 1 ? "-" + i : "") + "/" + file.path;
      const there = holds(root, path, file, data);
      if (!there && !vacant(root, path)) continue;
      if (!there) put(path, file);
      if (!holds(root, file.path, file, data)) outcome = "beside";
      break;
    }
  }
  return outcome;
}
