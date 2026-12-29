import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { check, escapeBytes, git, paths } from "./git.js";
import type { IndexEntry, Omission, Source } from "./format.js";
import { drive } from "./format.js";
import { inspectFile, readFile } from "./files.js";

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const lines = (buffer: Buffer) => buffer.toString().trimEnd().split("\n").filter(Boolean);

export async function changes(root: string, head: string, signal: AbortSignal, omit: (path: string, reason: Omission["reason"]) => void) {
  const run = git(root, signal);
  const [staged, changed, ignored, entries] = await Promise.all([
    run(["diff-index", "--cached", "--name-only", "--no-renames", "-z", head, "--"]),
    run(["ls-files", "-z", "--modified", "--others", "--exclude-standard"]),
    run(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ".context/", ".env", ".env.*", "**/.env", "**/.env.*"]),
    run(["ls-files", "-z", "-v", "--stage"]),
  ]);
  const invalid = (bytes: Buffer) => omit(escapeBytes(bytes), "encoding");
  const index = new Map<string, IndexEntry[]>(paths(staged, invalid).map(path => [path, []]));
  const names = new Set([...index.keys(), ...paths(changed, invalid), ...paths(ignored, invalid)]);
  for (const entry of paths(entries, row => invalid(row.subarray(row.indexOf(9) + 1)))) {
    const tab = entry.indexOf("\t"), path = entry.slice(tab + 1);
    const [flag, mode, hash, stage] = entry.slice(0, tab).split(" ");
    check(flag && mode && hash && stage);
    if ((flag === "S" || flag === "s") ? existsSync(join(root, path)) : flag !== flag.toUpperCase()) names.add(path);
    index.get(path)?.push({ mode, oid: hash, stage: Number(stage) });
  }
  return [...names].sort().filter(path => !path.endsWith("/") && !drive(path)).map(path => {
    signal.throwIfAborted();
    try { return { path, index: index.get(path), file: inspectFile(root, path) }; }
    catch { return { path, index: index.get(path), file: "unreadable" as const }; }
  });
}

export async function inventory(source: Source, signal: AbortSignal) {
  const inside = (path: string) => (path === source.workspaceRoot || path.startsWith(source.workspaceRoot + "/")) &&
    realpathSync(path) === path;
  check(inside(source.root));
  const run = git(source.root, signal);
  const common = (await run(["rev-parse", "--path-format=absolute", "--git-common-dir"])).toString().trimEnd();
  check(inside(common) && source.bases.every(base => oid.test(base)));
  const refs = lines(await run(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/zeros/archived", "refs/stash"]));
  const branches: [string, string][] = [];
  for (const ref of refs) {
    const [name, hash] = ref.split(" ");
    check(name && hash && oid.test(hash));
    if (name !== "refs/stash") branches.push([name.replace(/^refs\/(heads|zeros\/archived)\//, ""), hash]);
  }
  const stashes = refs.some(ref => ref.startsWith("refs/stash "))
    ? lines(await run(["log", "-g", "--format=%H", "refs/stash"])) : [];
  const omitted: Omission[] = [];
  const trees = [];
  const records = paths(await run(["worktree", "list", "--porcelain", "-z"]), bytes => {
    omitted.push({ repository: source.id, tree: "worktree", path: escapeBytes(bytes), reason: "encoding" });
  });
  for (let i = 0; i < records.length;) {
    const end = records.indexOf("", i);
    check(end >= i);
    const group = records.slice(i, end);
    i = end + 1;
    if (!group[0]?.startsWith("worktree ") || !group[1]?.startsWith("HEAD ")) continue;
    const root = group[0].slice("worktree ".length), head = group[1].slice("HEAD ".length);
    const name = group.find(line => line.startsWith("branch refs/heads/"))?.slice(18) ?? "detached-" + head.slice(0, 12);
    const omit = (path: string, reason: Omission["reason"]) => {
      omitted.push({ repository: source.id, tree: name, path, reason });
    };
    if (root !== source.root && !root.startsWith(homedir() + "/") && !root.startsWith("/tmp/")) {
      omit(root, "outside");
      continue;
    }
    try {
      if (!existsSync(root)) { omit(root, "missing"); continue; }
      check(realpathSync(root) === root && oid.test(head));
      const local = git(root, signal);
      const dir = (await local(["rev-parse", "--absolute-git-dir"])).toString().trimEnd();
      check((await local(["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"])).toString() === common + "\n" + root + "\n");
      check(inside(dir) && (dir === common || dir.startsWith(common + "/worktrees/")));
      let original: string | undefined;
      for (const marker of ["rebase-merge/orig-head", "rebase-apply/orig-head"]) {
        const info = inspectFile(dir, marker);
        if (!info) continue;
        check(typeof info === "object" && info.kind === "file" && info.size <= 65n);
        original = readFile(dir, marker, info).toString().trim();
        check(oid.test(original));
      }
      const files = await changes(root, head, signal, omit);
      const changed = files.reduce((last, item) => typeof item.file === "object" && item.file.changed > last ? item.file.changed : last, 0n);
      trees.push({ name, root, head, original, files, changed, main: root === source.root });
    } catch {
      signal.throwIfAborted();
      omit(root, "unreadable");
    }
  }
  return { source, branches, stashes, trees, omitted };
}
