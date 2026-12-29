import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { gzipSync } from "node:zlib";
import { readFile } from "./files.js";
import { blobId, WORKSPACE_LIMIT, type Source, type SmallBackup, type Repository, type Tree, type Omission } from "./format.js";
import { check, git } from "./git.js";
import { inventory } from "./inventory.js";
import { Contents } from "./objects.js";

type Inventory = Awaited<ReturnType<typeof inventory>>;

async function collect(items: Inventory[], signal: AbortSignal, limit: number) {
  const contents = new Contents(limit);
  const omitted: Omission[] = [];
  const repositories: Repository[] = [];
  const contexts = items.map(({ source, branches, stashes, trees }) => {
    const repo: Repository = { id: source.id, bases: source.bases, trees: [], branches: [], stashes: [], objects: [] };
    repositories.push(repo);
    const run = git(source.root, signal);
    const objects = new Set<string>();
    const refuse = (tree: string) => (path: string, reason: Omission["reason"]) => {
      omitted.push({ repository: source.id, tree, path, reason });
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
    if (!await include(name, head)) {
      for (const { path } of tree.files) skip(path, "dependency");
      continue;
    }
    const saved: Tree = { name, head, edits: [] };
    if (original && await include(name, original)) saved.original = original;
    repo.trees.push(saved);
    for (const { path, index, file } of tree.files) {
      signal.throwIfAborted();
      if (typeof file === "string") { skip(path, file); continue; }
      if (index) {
        const ids = index.filter(e => e.mode !== "160000").map(e => e.oid);
        if (!await contents.importObjects(run, ids, (_, reason) => skip(path, reason))) continue;
        for (const id of ids) objects.add(id);
      }
      const bytes = file && readFile(tree.root, path, file);
      const oid = bytes && blobId(bytes, head);
      if (bytes && oid && !contents.add(oid, { type: "blob", bytes })) { skip(path, "workspace_limit"); continue; }
      saved.edits.push({ path, ...(index && { index }), file: file && oid ? { oid, mode: file.mode } : null });
    }
  }
  for (const { repo, branches, stashes, objects, include } of contexts) {
    for (const [name, hash] of branches) if (await include(name, hash)) repo.branches.push([name, hash]);
    for (const [i, hash] of stashes.entries()) if (await include("stash@{" + i + "}", hash)) repo.stashes.push(hash);
    repo.objects = [...objects];
  }
  const manifest = { version: 2 as const, repositories, omitted };
  const header = Buffer.from(JSON.stringify({ ...manifest, parts: [...contents.data].map(([id, p]) => [id, p.type, p.bytes.length]) }) + "\n");
  const bytes = Buffer.concat([header, ...[...contents.data.values()].map(p => p.bytes)]);
  const fingerprint = createHash("sha256").update(bytes).digest("hex");
  return { save: { ...manifest, data: contents.data, fingerprint }, size: gzipSync(bytes, { level: 1 }).length };
}

export async function captureSmallBackup(sources: Source[], wake?: AbortSignal): Promise<SmallBackup> {
  const timeout = AbortSignal.timeout(15_000);
  const signal = wake ? AbortSignal.any([wake, timeout]) : timeout;
  try {
    check(sources.length && new Set(sources.map(s => s.id)).size === sources.length);
    const scan = async () => {
      const items = [];
      for (const source of sources) items.push(await inventory(source, signal));
      return items;
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await scan();
      let result = await collect(before, signal, WORKSPACE_LIMIT);
      if (result.size > WORKSPACE_LIMIT) {
        result = await collect(before, signal, WORKSPACE_LIMIT - (result.size - WORKSPACE_LIMIT) - 4096);
        check(result.size <= WORKSPACE_LIMIT);
      }
      if (isDeepStrictEqual(before, await scan())) {
        signal.throwIfAborted();
        return result.save;
      }
    }
  } catch {
    if (wake?.aborted) throw new Error("backup_wake");
    if (timeout.aborted) throw new Error("backup_timeout");
  }
  throw new Error("backup_inconsistent");
}
