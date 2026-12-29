import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";
import { projectFiles, readFile } from "./files.js";
import { blobId, WORKSPACE_LIMIT, type Source, type SmallBackup, type Repository, type Tree, type Omission } from "./format.js";
import { check, git } from "./git.js";
import { changes, inventory } from "./inventory.js";
import { Contents } from "./objects.js";

type Inventory = Awaited<ReturnType<typeof inventory>>;

type Survey = { items: Inventory[]; omitted: Omission[]; shared?: { root: string; files: ReturnType<typeof projectFiles> } };

async function collect({ items, shared, omitted: misses }: Survey, signal: AbortSignal, limit: number) {
  const contents = new Contents(limit);
  const omitted = [...misses, ...items.flatMap(i => i.omitted)];
  const project: SmallBackup["project"] = [];
  if (shared) {
    for (const { path, file } of shared.files) {
      signal.throwIfAborted();
      check(file);
      if (typeof file === "string") {
        omitted.push({ repository: "", tree: "project", path, reason: file });
        continue;
      }
      const bytes = readFile(shared.root, path, file);
      const oid = blobId(bytes, items.find(item => item.trees.length)!.trees[0]!.head);
      if (contents.add(oid, { type: "blob", bytes })) project.push({ path, oid, kind: file.kind });
      else omitted.push({ repository: "", tree: "project", path, reason: "workspace_limit" });
    }
  }
  const repositories: Repository[] = [];
  const contexts = items.map(({ source, branches, stashes, trees }) => {
    const repo: Repository = { id: source.id, bases: [...source.bases], trees: [], branches: [], stashes: [], objects: [] };
    repositories.push(repo);
    const run = git(source.root, signal);
    const objects = new Set<string>();
    const reported = new Set<string>();
    const refuse = (tree: string) => (path: string, reason: Omission["reason"]) => {
      const key = JSON.stringify([tree, path, reason]);
      if (!reported.has(key)) omitted.push({ repository: source.id, tree, path, reason });
      reported.add(key);
    };
    const heads = new Set<string>();
    const include = async (name: string, head: string) => {
      if (heads.has(head)) return true;
      const ids = await contents.history(run, head, source.bases, refuse(name));
      if (!ids) return false;
      heads.add(head);
      for (const id of ids) objects.add(id);
      return true;
    };
    return { repo, branches, stashes, trees, run, objects, refuse, include };
  });

  const ordered = contexts.flatMap(context => context.trees.map(tree => ({ tree, context })));
  ordered.sort((a, b) => Number(b.tree.main) - Number(a.tree.main) || Number(b.tree.changed - a.tree.changed));
  for (const { tree, context } of ordered) {
    const { name, head, original } = tree;
    const { repo, include, run, objects } = context;
    const skip = context.refuse(name);
    let files = tree.files, base = head;
    if (!await include(name, head)) {
      skip("", "history");
      const ancestor = repo.bases.length && await run(["merge-base", head, ...repo.bases]).catch(() => null);
      if (!ancestor) {
        for (const { path } of tree.files) skip(path, "dependency");
        continue;
      }
      // Comparing the live index against the last shared commit also includes
      // the small files that were committed beside the excluded object.
      base = ancestor.toString().trim();
      files = await changes(tree.root, base, signal, skip);
    }
    const saved: Tree = { name, head: base, edits: [] };
    if (original && await include(name, original)) saved.original = original;
    repo.trees.push(saved);
    let count = 0;
    for (const { path, index, file } of files) {
      if (++count % 64 === 0) await setImmediate(undefined, { signal });
      signal.throwIfAborted();
      let staged = index;
      if (index) {
        const ids = [...new Set(index.filter(e => e.mode !== "160000").map(e => e.oid))];
        if (await contents.importObjects(run, ids, (_, reason) => skip(path, reason))) {
          for (const id of ids) objects.add(id);
        } else staged = undefined;
      }
      if (typeof file !== "string") {
        const bytes = file && readFile(tree.root, path, file);
        const oid = bytes && blobId(bytes, head);
        if (!bytes || !oid || contents.add(oid, { type: "blob", bytes })) {
          saved.edits.push({ path, ...(staged && { index: staged }), file: file && oid ? { oid, mode: file.mode, kind: file.kind } : null });
          continue;
        }
        skip(path, "workspace_limit");
      } else skip(path, file);
      // Even if the working copy won't fit, keep its independent staged version.
      if (staged) {
        const entry = staged.find(e => e.stage === 0 && e.mode !== "160000");
        saved.edits.push({ path, index: staged, file: entry ? { oid: entry.oid, kind: entry.mode === "120000" ? "link" : "file", mode: parseInt(entry.mode, 8) & 0o777 } : null });
      }
    }
    if (base !== head) check(isDeepStrictEqual(files, await changes(tree.root, base, signal, skip)));
  }
  for (const { repo, branches, stashes, objects, include } of contexts) {
    for (const [name, hash] of branches) {
      if (repo.trees.some(tree => tree.name === name && tree.head !== hash)) continue;
      if (await include(name, hash)) repo.branches.push([name, hash]);
    }
    for (const [i, hash] of stashes.entries()) if (await include("stash@{" + i + "}", hash)) repo.stashes.push(hash);
    repo.objects = [...objects];
  }
  const manifest = { version: 2 as const, project, repositories, omitted };
  const header = Buffer.from(JSON.stringify({ ...manifest, parts: [...contents.data].map(([id, p]) => [id, p.type, p.bytes.length]) }) + "\n");
  const digest = createHash("sha256");
  const packed: Buffer[] = [];
  await pipeline(function* () {
    digest.update(header);
    yield header;
    for (const part of contents.data.values()) {
      digest.update(part.bytes);
      yield part.bytes;
    }
  }, createGzip({ level: 1 }), async chunks => {
    for await (const chunk of chunks) packed.push(chunk);
  }, { signal });
  return { ...manifest, data: contents.data, fingerprint: digest.digest("hex"), packed: Buffer.concat(packed) };
}

export async function captureSmallBackup(sources: Source[], { wake, projectRoot }: { wake?: AbortSignal; projectRoot?: string } = {}): Promise<SmallBackup> {
  const deadline = performance.now() + 15_000;
  const timeout = AbortSignal.timeout(15_000);
  const signal = wake ? AbortSignal.any([wake, timeout]) : timeout;
  try {
    check(sources.length && new Set(sources.map(s => s.id)).size === sources.length);
    if (projectRoot) check(realpathSync(projectRoot) === projectRoot && sources.every(s =>
      s.root.startsWith(projectRoot + "/") && (s.workspaceRoot === projectRoot || projectRoot.startsWith(s.workspaceRoot + "/"))));
    const scan = async (): Promise<Survey> => {
      const items: Inventory[] = [], omitted: Omission[] = [];
      for (const source of sources) {
        try { items.push(await inventory(source, signal)); }
        catch {
          signal.throwIfAborted();
          omitted.push({ repository: source.id, tree: "", path: "", reason: "unreadable" });
        }
      }
      check(items.some(item => item.trees.length));
      return projectRoot ? { items, omitted, shared: { root: projectRoot, files: projectFiles(projectRoot, signal) } } : { items, omitted };
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await scan();
      let result = await collect(before, signal, WORKSPACE_LIMIT);
      if (result.packed.length > WORKSPACE_LIMIT) {
        result = await collect(before, signal, WORKSPACE_LIMIT - (result.packed.length - WORKSPACE_LIMIT) - 4096);
        check(result.packed.length <= WORKSPACE_LIMIT);
      }
      if (isDeepStrictEqual(before, await scan())) {
        signal.throwIfAborted();
        check(performance.now() < deadline);
        return result;
      }
    }
  } catch {
    if (wake?.aborted) throw new Error("backup_wake");
    if (timeout.aborted || performance.now() >= deadline) throw new Error("backup_timeout");
  }
  throw new Error("backup_inconsistent");
}
